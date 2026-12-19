// Web Audio broadcast mixer for Spore Radio: sums the docked playlist element and an optional
// live talkover microphone into a single stable MediaStream with smooth ducking and a limiter.
// No React or Tauri imports, and no TS parameter properties or enums so Node can import it directly.

export interface RadioMixerOptions {
  /** Music bed gain while talking, clamped to [0, 1]. Defaults to 0.2. */
  duckLevel?: number;
  /** Microphone gain while talking, clamped to [0, 2]. Defaults to 1.0. */
  micVolume?: number;
  /** Optional factory for unit tests; defaults to `new AudioContext()` (system sample rate). */
  createAudioContext?: () => AudioContext;
}

/** Exponential time constants (seconds); 3× reaches ~95% of target. */
export const DUCK_DOWN_TC = 0.08; // ~240 ms
export const DUCK_UP_TC = 0.18; // ~540 ms
export const MIC_IN_TC = 0.012; // ~36 ms
export const MIC_OUT_TC = 0.02; // ~60 ms

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

type HoldableAudioParam = AudioParam & {
  cancelAndHoldAtTime?: (cancelTime: number) => AudioParam;
};

function rampParam(param: AudioParam, now: number, target: number, timeConstant: number): void {
  const holdable = param as HoldableAudioParam;
  if (typeof holdable.cancelAndHoldAtTime === 'function') {
    holdable.cancelAndHoldAtTime(now);
  } else {
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
  }
  param.setTargetAtTime(target, now, timeConstant);
}

export class RadioBroadcastMixer {
  readonly stream: MediaStream;

  private ctx: AudioContext;
  private musicGain: GainNode;
  private micGain: GainNode;
  private limiter: DynamicsCompressorNode;
  private destination: MediaStreamAudioDestinationNode;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private micSamples: Float32Array<ArrayBuffer> | null = null;
  private keepAlive: GainNode | null = null;
  private onMicEnded: (() => void) | null = null;
  private micTrackEndedHandler: (() => void) | null = null;
  private _duckLevel: number;
  private _micVolume: number;
  private _talking = false;
  private _closed = false;

  constructor(audioEl: HTMLMediaElement, options: RadioMixerOptions = {}) {
    this._duckLevel = clamp(options.duckLevel ?? 0.2, 0, 1);
    this._micVolume = clamp(options.micVolume ?? 1.0, 0, 2);

    // Keep system default sample rate so createMediaStreamSource(micStream) never mismatches.
    const createCtx = options.createAudioContext ?? (() => new AudioContext());
    this.ctx = createCtx();

    const musicSource = this.ctx.createMediaElementSource(audioEl);
    this.musicGain = this.ctx.createGain();
    this.musicGain.gain.value = 1;

    this.micGain = this.ctx.createGain();
    this.micGain.gain.value = 0;

    this.limiter = this.ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -3;
    this.limiter.knee.value = 6;
    this.limiter.ratio.value = 12;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.15;

    this.destination = this.ctx.createMediaStreamDestination();
    this.stream = this.destination.stream;

    musicSource.connect(this.musicGain);
    this.musicGain.connect(this.limiter);
    this.micGain.connect(this.limiter);
    this.limiter.connect(this.destination);
  }

  resume(): void {
    if (!this._closed && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
  }

  get armed(): boolean {
    return this.micStream !== null;
  }

  get talking(): boolean {
    return this._talking;
  }

  get duckLevel(): number {
    return this._duckLevel;
  }

  get micVolume(): number {
    return this._micVolume;
  }

  armMic(stream: MediaStream, onEnded?: () => void): void {
    if (this._closed) return;
    if (this.armed) {
      this.disarmMic();
    }
    this.resume();

    this.micStream = stream;
    this.onMicEnded = onEnded ?? null;

    this.micSource = this.ctx.createMediaStreamSource(stream);
    this.micAnalyser = this.ctx.createAnalyser();
    this.micAnalyser.fftSize = 256;
    this.micAnalyser.smoothingTimeConstant = 0.7;
    this.micSamples = new Float32Array(this.micAnalyser.fftSize);

    // Zero-gain sink keeps micAnalyser live even before broadcasting starts, with no local echo.
    this.keepAlive = this.ctx.createGain();
    this.keepAlive.gain.value = 0;

    this.micSource.connect(this.micAnalyser);
    this.micAnalyser.connect(this.micGain);
    this.micAnalyser.connect(this.keepAlive);
    this.keepAlive.connect(this.ctx.destination);

    const track = stream.getAudioTracks()[0];
    if (track) {
      const handler = () => {
        const cb = this.onMicEnded;
        this.disarmMic();
        cb?.();
      };
      this.micTrackEndedHandler = handler;
      track.addEventListener('ended', handler);
    }
  }

  disarmMic(): void {
    if (this._talking) {
      this.setTalking(false);
    }

    const stream = this.micStream;
    const handler = this.micTrackEndedHandler;
    if (stream) {
      const track = stream.getAudioTracks()[0];
      if (track && handler) {
        track.removeEventListener('ended', handler);
      }
      for (const t of stream.getTracks()) {
        t.stop();
      }
    }

    try {
      this.micSource?.disconnect();
    } catch {}
    try {
      this.micAnalyser?.disconnect();
    } catch {}
    try {
      this.keepAlive?.disconnect();
    } catch {}

    this.micStream = null;
    this.micSource = null;
    this.micAnalyser = null;
    this.micSamples = null;
    this.keepAlive = null;
    this.onMicEnded = null;
    this.micTrackEndedHandler = null;
  }

  setTalking(active: boolean): boolean {
    if (this._closed) return false;
    if (active && !this.armed) return false;
    if (this._talking === active) return this._talking;

    this.resume();
    this._talking = active;
    const now = this.ctx.currentTime;

    if (active) {
      rampParam(this.musicGain.gain, now, this._duckLevel, DUCK_DOWN_TC);
      rampParam(this.micGain.gain, now, this._micVolume, MIC_IN_TC);
    } else {
      rampParam(this.micGain.gain, now, 0, MIC_OUT_TC);
      rampParam(this.musicGain.gain, now, 1, DUCK_UP_TC);
    }
    return this._talking;
  }

  setDuckLevel(level: number): void {
    this._duckLevel = clamp(level, 0, 1);
    if (!this._closed && this._talking) {
      rampParam(this.musicGain.gain, this.ctx.currentTime, this._duckLevel, 0.03);
    }
  }

  setMicVolume(volume: number): void {
    this._micVolume = clamp(volume, 0, 2);
    if (!this._closed && this._talking) {
      rampParam(this.micGain.gain, this.ctx.currentTime, this._micVolume, 0.02);
    }
  }

  getMicLevel(): number {
    if (!this.micAnalyser || !this.micSamples) return 0;
    this.micAnalyser.getFloatTimeDomainData(this.micSamples);
    let peak = 0;
    for (let i = 0; i < this.micSamples.length; i++) {
      const abs = Math.abs(this.micSamples[i]);
      if (abs > peak) peak = abs;
    }
    return clamp(peak, 0, 1);
  }

  close(): void {
    if (this._closed) return;
    this.disarmMic();
    this._closed = true;
    void this.ctx.close().catch(() => {});
  }
}
