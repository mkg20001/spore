// WebRTC backend selection. The webview's own RTCPeerConnection is used where it exists; where it
// doesn't (WebKitGTK is built without WebRTC by default), a Rust implementation (src-tauri/src/rtc.rs)
// stands in behind the same interface. The backend can also be forced in settings.
import { Channel, invoke } from '@tauri-apps/api/core';

export type RtcBackend = 'auto' | 'webview' | 'rust';
const BACKEND_KEY = 'spore_rtc_backend';

export const webviewHasWebRtc = (): boolean => typeof RTCPeerConnection !== 'undefined';

export function getRtcBackend(): RtcBackend {
  const stored = localStorage.getItem(BACKEND_KEY);
  return stored === 'webview' || stored === 'rust' ? stored : 'auto';
}

export function setRtcBackend(backend: RtcBackend): void {
  localStorage.setItem(BACKEND_KEY, backend);
}

/** Whether new connections will use the Rust backend. */
export function usingRustRtc(): boolean {
  const backend = getRtcBackend();
  return backend === 'rust' || (backend === 'auto' && !webviewHasWebRtc());
}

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
  | { type: 'close'; channel: number };

/** The subset of RTCPeerConnection the app uses, backed by Rust. */
export class RustPeerConnection extends EventTarget {
  connectionState: RTCPeerConnectionState = 'new';
  iceGatheringState: RTCIceGatheringState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  ondatachannel: ((ev: { channel: RTCDataChannel }) => void) | null = null;
  onconnectionstatechange: ((ev: Event) => void) | null = null;

  /** Resolves to the Rust peer id. */
  readonly ready: Promise<number>;
  private readonly channels = new Map<number, RustDataChannel>();
  /** Channels created locally whose Rust id isn't assigned yet; offers must include them. */
  private pendingChannels: Promise<unknown>[] = [];
  private closed = false;

  constructor(config: RTCConfiguration) {
    super();
    const iceServers = (config.iceServers ?? []).flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
    const toJs = new Channel<ArrayBuffer | RtcEvent>();
    toJs.onmessage = (msg) => (msg instanceof ArrayBuffer ? this.onFrame(msg) : this.onEvent(msg));
    this.ready = invoke<number>('rtc_new_peer', { iceServers, toJs });
  }

  createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel {
    const dc = new RustDataChannel(label, this);
    const created = this.ready
      .then((peer) => invoke<number>('rtc_create_data_channel', { peer, label, ordered: init?.ordered ?? true }))
      .then((id) => {
        dc.bind(id);
        this.channels.set(id, dc);
      });
    this.pendingChannels.push(created);
    return dc as unknown as RTCDataChannel;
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

  private onEvent(ev: RtcEvent) {
    switch (ev.type) {
      case 'connectionState':
        if (!this.closed) this.setConnectionState(ev.state);
        break;
      case 'dataChannel': {
        const dc = new RustDataChannel(ev.label, this);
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
    }
  }

  /** Raw frame from Rust: [channel u16 BE][is_text u8][payload]. */
  private onFrame(buf: ArrayBuffer) {
    const view = new DataView(buf);
    const dc = this.channels.get(view.getUint16(0));
    if (!dc) return;
    const payload = buf.slice(3);
    dc.deliver(view.getUint8(2) === 1 ? new TextDecoder().decode(payload) : payload);
  }
}

/** The subset of RTCDataChannel the app uses. Messages are always delivered as ArrayBuffer/string. */
class RustDataChannel extends EventTarget {
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'arraybuffer';
  /** Bytes handed to send() that Rust hasn't accepted yet (Rust waits while its own buffer is full). */
  bufferedAmount = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;

  private id: number | null = null;
  /** Sends go out one at a time so they reach Rust in order. */
  private sendQueue: Promise<void> = Promise.resolve();

  constructor(
    readonly label: string,
    private readonly pc: RustPeerConnection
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
      .then(async () => {
        const peer = await this.pc.ready;
        await invoke('rtc_send', bytes, {
          headers: { peer: String(peer), channel: String(channel), text: isText ? '1' : '0' },
        });
      })
      .catch((e) => console.error(`[rtc] send on channel ${channel} failed:`, e))
      .finally(() => {
        this.bufferedAmount -= bytes.byteLength;
      });
  }

  close(): void {
    if (this.id === null || this.readyState === 'closed') return;
    this.readyState = 'closing';
    const channel = this.id;
    void this.pc.ready
      .then((peer) => invoke('rtc_close_channel', { peer, channel }))
      .catch((e) => console.error('[rtc] channel close failed:', e));
  }

  setState(state: 'open' | 'closed') {
    if (this.readyState === state) return;
    this.readyState = state;
    const ev = new Event(state === 'open' ? 'open' : 'close');
    (state === 'open' ? this.onopen : this.onclose)?.(ev);
    this.dispatchEvent(ev);
  }

  deliver(data: string | ArrayBuffer) {
    const ev = new MessageEvent('message', { data });
    this.onmessage?.(ev);
    this.dispatchEvent(ev);
  }
}
