// WebRTC backend selection. The webview's own RTCPeerConnection is used where it exists; where it
// doesn't (WebKitGTK is built without WebRTC by default), a Rust implementation (src-tauri/src/rtc.rs)
// stands in behind the same interface. The backend can also be forced in settings.
// 'libp2p' (src/lib/libp2p.ts) connects peers that publish libp2p info without WebRTC, and uses the
// 'auto' WebRTC choice for peers that don't.
import { Channel, invoke } from '@tauri-apps/api/core';

export type RtcBackend = 'auto' | 'webview' | 'rust' | 'libp2p';
const BACKEND_KEY = 'spore_rtc_backend';

export const webviewHasWebRtc = (): boolean => typeof RTCPeerConnection !== 'undefined';

export function getRtcBackend(): RtcBackend {
  const stored = localStorage.getItem(BACKEND_KEY);
  return stored === 'webview' || stored === 'rust' || stored === 'libp2p' ? stored : 'auto';
}

export function setRtcBackend(backend: RtcBackend): void {
  localStorage.setItem(BACKEND_KEY, backend);
}

/** Whether new WebRTC connections will use the Rust backend. */
export function usingRustRtc(): boolean {
  const backend = getRtcBackend();
  return backend === 'rust' || ((backend === 'auto' || backend === 'libp2p') && !webviewHasWebRtc());
}

/** Whether libp2p mode is on: peers in the libp2p directory are reached over libp2p. */
export const usingLibp2p = (): boolean => getRtcBackend() === 'libp2p';

export function createPeerConnection(config: RTCConfiguration): RTCPeerConnection {
  if (usingRustRtc()) return new RustPeerConnection(config) as unknown as RTCPeerConnection;
  if (!webviewHasWebRtc()) {
    throw new Error('WebRTC backend is set to "webview", but this webview has no WebRTC support');
  }
  return new RTCPeerConnection(config);
}

type RtcEvent =
  | { type: 'connectionState'; state: RTCPeerConnectionState }
  | { type: 'dataChannel'; channel: number; label: string }
  | { type: 'open'; channel: number }
  | { type: 'close'; channel: number }
  | { type: 'track' };

/** Frames on this channel id carry decoded radio audio (see AUDIO_FRAME_CHANNEL in rtc.rs). */
const AUDIO_FRAME_CHANNEL = 0xffff;
/** Opus' rate; PCM is exchanged with Rust at 48 kHz, so the audio contexts run at it too. */
const SAMPLE_RATE = 48000;

// ScriptProcessorNode, not AudioWorklet: in WebKitGTK an AudioContext that loads a worklet module
// gets stuck "interrupted" and never renders, while ScriptProcessor runs reliably.
const BLOCK = 2048; // ~43 ms per callback: slack for main-thread hiccups

export function newAudioContext(): AudioContext {
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  // Contexts created outside a click start suspended in WebKit and render nothing; create them inside
  // the click handler (before any await). As a fallback, resume on the next interaction.
  ctx.onstatechange = () => console.info(`[audio] context ${ctx.state}`);
  const resume = () => {
    if (ctx.state === 'suspended') ctx.resume().catch((e) => console.warn('[audio] resume failed:', e));
  };
  resume();
  const unlock = resume;
  document.addEventListener('pointerdown', unlock, { once: true });
  document.addEventListener('keydown', unlock, { once: true });
  return ctx;
}

const toInt16 = (x: number) => Math.max(-32768, Math.min(32767, Math.round(x * 32767)));

/** Jitter buffer for incoming interleaved stereo Int16 PCM. */
export class PcmPlayer {
  private queue: Int16Array[] = [];
  private offset = 0; // samples consumed from queue[0]
  private buffered = 0; // frames (per channel) queued
  private playing = false;
  // Start (and restart after an underrun) once this much is queued; cap to bound latency.
  private readonly startAt = 0.12 * SAMPLE_RATE;
  private readonly maxBuffered = 1 * SAMPLE_RATE;

  push(pcm: Int16Array) {
    this.queue.push(pcm);
    this.buffered += pcm.length / 2;
    while (this.buffered > this.maxBuffered && this.queue.length > 1) {
      const dropped = this.queue.shift()!;
      this.buffered -= (dropped.length - this.offset) / 2;
      this.offset = 0;
    }
  }

  /** Fills one output block; outputs silence while (re)buffering. */
  fill(left: Float32Array, right: Float32Array) {
    if (!this.playing && this.buffered >= this.startAt) this.playing = true;
    for (let i = 0; i < left.length; i++) {
      const frame = this.queue[0];
      if (!this.playing || !frame) {
        this.playing = false; // underrun: silence until the buffer refills
        left[i] = right[i] = 0;
        continue;
      }
      left[i] = frame[this.offset] / 32768;
      right[i] = frame[this.offset + 1] / 32768;
      this.offset += 2;
      this.buffered -= 1;
      if (this.offset >= frame.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }
  }
}

/**
 * A broadcast stream encoded by Rust once for all listeners: the stream's audio is tapped as PCM and
 * pushed to a Rust audio source, which each listener's peer connection gets a track of.
 */
interface BroadcastSource {
  id: Promise<number>;
  users: number;
  close: () => void;
}
const broadcastSources = new Map<MediaStream, BroadcastSource>();

/**
 * Taps `stream` as interleaved stereo Int16 PCM at 48 kHz and hands it to `push`, one call at a time
 * so it arrives in order. Returns a function that stops the tap.
 */
export function tapPcm(stream: MediaStream, push: (pcm: Uint8Array) => Promise<unknown>): () => void {
  let closed = false;
  const ctx = newAudioContext();
  const tap = ctx.createScriptProcessor(BLOCK, 2, 2);
  ctx.createMediaStreamSource(stream).connect(tap);
  // A ScriptProcessor only runs while connected to the output; its output stays silent.
  tap.connect(ctx.destination);
  let pushes: Promise<unknown> = Promise.resolve();
  tap.onaudioprocess = (e) => {
    e.outputBuffer.getChannelData(0).fill(0);
    e.outputBuffer.getChannelData(1).fill(0);
    if (closed) return;
    const left = e.inputBuffer.getChannelData(0);
    const right = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : left; // mono -> both
    const pcm = new Int16Array(left.length * 2);
    for (let i = 0; i < left.length; i++) {
      pcm[2 * i] = toInt16(left[i]);
      pcm[2 * i + 1] = toInt16(right[i]);
    }
    const bytes = new Uint8Array(pcm.buffer);
    pushes = pushes.then(() => push(bytes)).catch((err) => console.error('[rtc] audio push failed:', err));
  };
  return () => {
    closed = true;
    void ctx.close();
  };
}

/** Plays interleaved stereo Int16 PCM pushed to `pcm` into a MediaStream. */
export function startPcmPlayback(): { ctx: AudioContext; pcm: PcmPlayer; stream: MediaStream } {
  const ctx = newAudioContext();
  const pcm = new PcmPlayer();
  const node = ctx.createScriptProcessor(BLOCK, 0, 2);
  node.onaudioprocess = (e) => pcm.fill(e.outputBuffer.getChannelData(0), e.outputBuffer.getChannelData(1));
  const dest = ctx.createMediaStreamDestination();
  node.connect(dest);
  return { ctx, pcm, stream: dest.stream };
}

function acquireBroadcastSource(stream: MediaStream): BroadcastSource {
  const existing = broadcastSources.get(stream);
  if (existing) {
    existing.users++;
    return existing;
  }
  let stopTap: (() => void) | null = null;
  let closed = false;
  const id = (async () => {
    const sourceId = await invoke<number>('rtc_audio_source_new');
    if (!closed) {
      stopTap = tapPcm(stream, (bytes) => invoke('rtc_audio_push', bytes, { headers: { source: String(sourceId) } }));
    }
    return sourceId;
  })();
  const source: BroadcastSource = {
    id,
    users: 1,
    close: () => {
      closed = true;
      broadcastSources.delete(stream);
      stopTap?.();
      void id.then((sourceId) => invoke('rtc_audio_source_close', { source: sourceId })).catch(() => {});
    },
  };
  broadcastSources.set(stream, source);
  return source;
}

function releaseBroadcastSource(source: BroadcastSource) {
  if (--source.users === 0) source.close();
}

/** The subset of RTCPeerConnection the app uses, backed by Rust. */
export class RustPeerConnection extends EventTarget {
  connectionState: RTCPeerConnectionState = 'new';
  iceGatheringState: RTCIceGatheringState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  ondatachannel: ((ev: { channel: RTCDataChannel }) => void) | null = null;
  onconnectionstatechange: ((ev: Event) => void) | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;

  /** Resolves to the Rust peer id. */
  readonly ready: Promise<number>;
  private readonly channels = new Map<number, RustDataChannel>();
  private readonly transport: ChannelTransport = {
    send: async (channel, bytes, isText) => {
      const peer = await this.ready;
      await invoke('rtc_send', bytes, { headers: { peer: String(peer), channel: String(channel), text: isText ? '1' : '0' } });
    },
    close: async (channel) => invoke('rtc_close_channel', { peer: await this.ready, channel }),
  };
  /** Channels/tracks being set up in Rust; offers must include them. */
  private pendingChannels: Promise<unknown>[] = [];
  private closed = false;
  private broadcasts: BroadcastSource[] = [];
  private player: { ctx: AudioContext; pcm: PcmPlayer } | null = null;

  constructor(config: RTCConfiguration) {
    super();
    const iceServers = (config.iceServers ?? []).flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
    const toJs = new Channel<ArrayBuffer | RtcEvent>();
    toJs.onmessage = (msg) => (msg instanceof ArrayBuffer ? this.onFrame(msg) : this.onEvent(msg));
    this.ready = invoke<number>('rtc_new_peer', { iceServers, toJs });
  }

  createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel {
    const dc = new RustDataChannel(label, this.transport);
    const created = this.ready
      .then((peer) => invoke<number>('rtc_create_data_channel', { peer, label, ordered: init?.ordered ?? true }))
      .then((id) => {
        dc.bind(id);
        this.channels.set(id, dc);
      });
    this.pendingChannels.push(created);
    return dc as unknown as RTCDataChannel;
  }

  /** Sends the stream's audio to this peer, Opus-encoded by Rust. Only audio is supported. */
  addTrack(track: MediaStreamTrack, ...streams: MediaStream[]): RTCRtpSender {
    if (track.kind !== 'audio') throw new Error('The Rust WebRTC backend only carries audio tracks');
    const source = acquireBroadcastSource(streams[0] ?? new MediaStream([track]));
    this.broadcasts.push(source);
    this.pendingChannels.push(
      Promise.all([this.ready, source.id]).then(([peer, sourceId]) =>
        invoke('rtc_add_audio_track', { peer, source: sourceId })
      )
    );
    return {} as RTCRtpSender;
  }

  // Rust applies the local description and waits for ICE gathering inside create*; the returned
  // description already carries every candidate, like a browser's after gathering completes.
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    const peer = await this.ready;
    await Promise.all(this.pendingChannels);
    return this.gathered(await invoke<RTCSessionDescriptionInit>('rtc_create_offer', { peer }));
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    const peer = await this.ready;
    return this.gathered(await invoke<RTCSessionDescriptionInit>('rtc_create_answer', { peer }));
  }

  async setLocalDescription(_desc?: RTCSessionDescriptionInit): Promise<void> {
    // Already applied by createOffer/createAnswer.
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    const peer = await this.ready;
    await invoke('rtc_set_remote_description', { peer, desc: { type: desc.type, sdp: desc.sdp } });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const source of this.broadcasts) releaseBroadcastSource(source);
    this.broadcasts = [];
    void this.player?.ctx.close();
    this.setConnectionState('closed');
    void this.ready.then((peer) => invoke('rtc_close_peer', { peer })).catch((e) => console.error('[rtc] close failed:', e));
  }

  private gathered(desc: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
    this.localDescription = desc;
    this.iceGatheringState = 'complete';
    this.dispatchEvent(new Event('icegatheringstatechange'));
    return desc;
  }

  private setConnectionState(state: RTCPeerConnectionState) {
    if (this.connectionState === state) return;
    this.connectionState = state;
    const ev = new Event('connectionstatechange');
    this.onconnectionstatechange?.(ev);
    this.dispatchEvent(ev);
  }

  /** @internal exposed for tests */
  onEvent(ev: RtcEvent) {
    switch (ev.type) {
      case 'connectionState':
        if (!this.closed) this.setConnectionState(ev.state);
        break;
      case 'dataChannel': {
        const dc = new RustDataChannel(ev.label, this.transport);
        dc.bind(ev.channel);
        this.channels.set(ev.channel, dc);
        this.ondatachannel?.({ channel: dc as unknown as RTCDataChannel });
        break;
      }
      case 'open':
        this.channels.get(ev.channel)?.setState('open');
        break;
      case 'close':
        this.channels.get(ev.channel)?.setState('closed');
        this.channels.delete(ev.channel);
        break;
      case 'track':
        this.startPlayer();
        break;
    }
  }

  /** Remote audio: Rust sends decoded PCM, played into a MediaStream handed out via a 'track' event. */
  private startPlayer() {
    if (this.player) return;
    const { ctx, pcm, stream } = startPcmPlayback();
    this.player = { ctx, pcm };
    const ev = Object.assign(new Event('track'), {
      track: stream.getAudioTracks()[0],
      streams: [stream],
    }) as unknown as RTCTrackEvent;
    this.ontrack?.(ev);
    this.dispatchEvent(ev);
  }

  /** Raw frame from Rust: [channel u16 BE][is_text u8][payload]. */
  /** @internal exposed for tests */
  onFrame(buf: ArrayBuffer) {
    const view = new DataView(buf);
    if (view.getUint16(0) === AUDIO_FRAME_CHANNEL) {
      this.player?.pcm.push(new Int16Array(buf.slice(3)));
      return;
    }
    const dc = this.channels.get(view.getUint16(0));
    if (!dc) return;
    const payload = buf.slice(3);
    dc.deliver(view.getUint8(2) === 1 ? new TextDecoder().decode(payload) : payload);
  }
}

/** How a RustDataChannel reaches its Rust side (the WebRTC backend, or libp2p mode). */
export interface ChannelTransport {
  send(channel: number, bytes: Uint8Array, isText: boolean): Promise<unknown>;
  close(channel: number): Promise<unknown>;
}

/** The subset of RTCDataChannel the app uses. Messages are always delivered as ArrayBuffer/string. */
export class RustDataChannel extends EventTarget {
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'arraybuffer';
  /** Bytes handed to send() that Rust hasn't accepted yet (Rust waits while its own buffer is full). */
  bufferedAmount = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  /** May return a promise: the libp2p transport makes the peer wait until it settles. */
  onmessage: ((ev: MessageEvent) => unknown) | null = null;

  private id: number | null = null;
  /** Sends go out one at a time so they reach Rust in order. */
  private sendQueue: Promise<void> = Promise.resolve();

  constructor(
    readonly label: string,
    private readonly transport: ChannelTransport
  ) {
    super();
  }

  bind(id: number) {
    this.id = id;
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 'open' || this.id === null) {
      throw new DOMException(`Data channel is ${this.readyState}`, 'InvalidStateError');
    }
    const isText = typeof data === 'string';
    const bytes = isText
      ? new TextEncoder().encode(data)
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const channel = this.id;
    this.bufferedAmount += bytes.byteLength;
    this.sendQueue = this.sendQueue
      .then(() => this.transport.send(channel, bytes, isText))
      .then(() => {})
      .catch((e) => console.error(`[rtc] send on channel ${channel} failed:`, e))
      .finally(() => {
        this.bufferedAmount -= bytes.byteLength;
      });
  }

  close(): void {
    if (this.id === null || this.readyState === 'closed') return;
    this.readyState = 'closing';
    void this.transport.close(this.id).catch((e) => console.error('[rtc] channel close failed:', e));
  }

  setState(state: 'open' | 'closed') {
    if (this.readyState === state) return;
    this.readyState = state;
    const ev = new Event(state === 'open' ? 'open' : 'close');
    (state === 'open' ? this.onopen : this.onclose)?.(ev);
    this.dispatchEvent(ev);
  }

  /** Returns what `onmessage` did. */
  deliver(data: string | ArrayBuffer): unknown {
    const ev = new MessageEvent('message', { data });
    const handled = this.onmessage?.(ev);
    this.dispatchEvent(ev);
    return handled;
  }
}
