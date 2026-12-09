// libp2p mode (src-tauri/src/libp2p_link.rs): one libp2p-rtc node per app. Peers find each other in
// the libp2p directory contract and connect directly, through a relay, or over Tor; channels look
// like RTCDataChannels to the rest of the app. Radio is Opus over a libp2p channel.
import { Channel, invoke } from '@tauri-apps/api/core';
import { ChannelTransport, RustDataChannel, startPcmPlayback, tapPcm } from './rtc';

export interface Libp2pSettings {
  /** Relay multiaddrs ending in /p2p/<id>; we reserve a slot so peers behind NAT can reach us. */
  relays: string[];
  /** Relay (metered) for other peers when we're publicly reachable. */
  relayForOthers: boolean;
  /** Host an onion service and use Tor as the last resort. */
  torFallback: boolean;
  /** Tor only: peers and the directory never learn our IP. */
  onionOnly: boolean;
}

const SETTINGS_KEY = 'spore_libp2p_settings';
/**
 * Public relay run by free-network (free-network/nixos-infra, host freenet-prod-mkg). Its identity
 * is persistent, so this address is stable. QUIC only: one reservation per relay is enough, and
 * QUIC reuses the port mapping hole punching relies on.
 */
export const DEFAULT_RELAYS = [
  '/ip4/65.21.82.174/udp/4001/quic-v1/p2p/12D3KooWSmjaPQihdewZJfqxdDP2GMBmgSZrWw3SVwX2yKdy7USt',
];
const DEFAULT_SETTINGS: Libp2pSettings = {
  relays: DEFAULT_RELAYS,
  relayForOthers: false,
  torFallback: true,
  onionOnly: false,
};

export function getLibp2pSettings(): Libp2pSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<Libp2pSettings>;
    return { ...DEFAULT_SETTINGS, ...stored };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function setLibp2pSettings(settings: Libp2pSettings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export interface Libp2pInfo {
  /** Our libp2p PeerId. */
  peerId: string;
  /** Addresses to publish: listen, relay-circuit and onion addresses. */
  addrs: string[];
  warnings: string[];
}

export type ConnectionKind = { type: 'direct' } | { type: 'relayed'; relay: string } | { type: 'tor' };

/** A snapshot of the node (libp2p_status): what the network view draws. */
export interface Libp2pStatus {
  peer_id: string;
  connections: { peer: string; addr: string; kind: ConnectionKind }[];
  /** Relays we hold a reservation on. */
  reservations: string[];
  /** Channel bytes per peer since the node started. */
  traffic: Record<string, { sent: number; received: number }>;
  /** Credit balance per peer (mostly relays): positive if it gave us more than we gave it. */
  balances: Record<string, number>;
}

type ToJs =
  | { type: 'channel'; channel: number; peer: string; label: string }
  | { type: 'close'; channel: number }
  | { type: 'connected'; peer: string; relayed: boolean; addr: string }
  | { type: 'disconnected'; peer: string }
  | { type: 'holePunched'; peer: string }
  | { type: 'radioEnded' };

/** Frames on this channel id carry decoded radio audio (AUDIO_FRAME_CHANNEL in rtc.rs). */
const AUDIO_FRAME_CHANNEL = 0xffff;

const transport: ChannelTransport = {
  send: (channel, bytes, isText) =>
    invoke('libp2p_send', bytes, { headers: { channel: String(channel), text: isText ? '1' : '0' } }),
  close: (channel) => invoke('libp2p_close_channel', { channel }),
};

/** A connection-state-shaped handle for radio sessions, so the radio UI treats both backends alike. */
export class Libp2pRadioSession extends EventTarget {
  connectionState: RTCPeerConnectionState = 'connected';
  constructor(private readonly onClose: () => void) {
    super();
  }
  setState(state: RTCPeerConnectionState) {
    if (this.connectionState === state) return;
    this.connectionState = state;
    this.dispatchEvent(new Event('connectionstatechange'));
  }
  close() {
    this.setState('closed');
    this.onClose();
  }
}

class Libp2pLink {
  private info: Promise<Libp2pInfo> | null = null;
  private readonly channels = new Map<number, RustDataChannel>();
  /** Called for channels remote peers open. */
  onChannel: ((dc: RTCDataChannel, peer: string, label: string) => void) | null = null;
  private player: {
    ctx: AudioContext;
    push: (pcm: Int16Array) => void;
    session: Libp2pRadioSession;
    frames: number;
  } | null = null;
  private broadcast: { users: number; stopTap: () => void; ready: Promise<unknown> } | null = null;

  /** Starts the node (once; later calls return the same info). */
  start(): Promise<Libp2pInfo> {
    if (!this.info) {
      const toJs = new Channel<ArrayBuffer | ToJs>();
      toJs.onmessage = (msg) => (msg instanceof ArrayBuffer ? this.onFrame(msg) : this.onEvent(msg));
      this.info = invoke<Libp2pInfo>('libp2p_start', { settings: getLibp2pSettings(), toJs }).catch((err) => {
        this.info = null;
        throw err;
      });
      void this.info.then((info) => {
        for (const warning of info.warnings) console.warn('[libp2p]', warning);
      });
    }
    return this.info;
  }

  async stop(): Promise<void> {
    if (!this.info) return;
    this.info = null;
    for (const dc of this.channels.values()) dc.setState('closed');
    this.channels.clear();
    this.stopPlayer();
    this.broadcast?.stopTap();
    this.broadcast = null;
    await invoke('libp2p_stop');
  }

  /** The node's connections and traffic; null if it isn't running. */
  async status(): Promise<Libp2pStatus | null> {
    if (!this.info) return null;
    await this.info;
    return invoke<Libp2pStatus>('libp2p_status');
  }

  /** Restarts with the current settings, e.g. after they changed. */
  async restart(): Promise<Libp2pInfo> {
    await this.stop();
    return this.start();
  }

  /** Dials `peer` (a libp2p PeerId) and opens a channel to it. */
  async connect(peer: string, addrs: string[], label: string): Promise<RTCDataChannel> {
    await this.start();
    await invoke('libp2p_dial', { peer, addrs });
    const id = await invoke<number>('libp2p_open_channel', { peer, label });
    return this.adopt(id, label);
  }

  private adopt(id: number, label: string): RTCDataChannel {
    const dc = new RustDataChannel(label, transport);
    dc.bind(id);
    this.channels.set(id, dc);
    dc.setState('open');
    return dc as unknown as RTCDataChannel;
  }

  /**
   * Broadcasts `stream` to every listener that tunes in; release with the returned function.
   * Call it from the click handler: the audio tap is created before the first await, because an
   * AudioContext created later starts suspended in WebKit and taps nothing.
   */
  acquireBroadcast(stream: MediaStream): Promise<() => void> {
    if (!this.broadcast) {
      const ready = this.start().then(() => invoke('libp2p_radio_start'));
      // PCM taken before the node is ready waits for it, in order.
      const stopTap = tapPcm(stream, (pcm) => ready.then(() => invoke('libp2p_radio_push', pcm)));
      this.broadcast = { users: 0, stopTap, ready };
    }
    const broadcast = this.broadcast;
    broadcast.users++;
    const release = () => {
      if (this.broadcast !== broadcast || --broadcast.users > 0) return;
      broadcast.stopTap();
      this.broadcast = null;
      void invoke('libp2p_radio_stop').catch((e) => console.error('[libp2p] stopping the broadcast failed:', e));
    };
    return broadcast.ready.then(
      () => release,
      (err) => {
        release();
        throw err;
      }
    );
  }

  /**
   * Tunes in to a broadcaster; resolves to the playing audio. Call it from the click handler: the
   * playback AudioContext is created before the first await (see acquireBroadcast).
   */
  async listenRadio(peer: string, addrs: string[]): Promise<{ session: Libp2pRadioSession; stream: MediaStream }> {
    this.stopPlayer();
    const { ctx, pcm, stream } = startPcmPlayback();
    const session = new Libp2pRadioSession(() => {
      this.stopPlayer();
      void invoke('libp2p_radio_leave');
    });
    this.player = { ctx, push: (frame) => pcm.push(frame), session, frames: 0 };
    try {
      await this.start();
      await invoke('libp2p_radio_listen', { peer, addrs });
    } catch (err) {
      this.stopPlayer();
      throw err;
    }
    return { session, stream };
  }

  private stopPlayer() {
    void this.player?.ctx.close();
    this.player = null;
  }

  private onEvent(ev: ToJs) {
    switch (ev.type) {
      case 'channel':
        this.onChannel?.(this.adopt(ev.channel, ev.label), ev.peer, ev.label);
        break;
      case 'close':
        this.channels.get(ev.channel)?.setState('closed');
        this.channels.delete(ev.channel);
        break;
      case 'radioEnded':
        this.player?.session.setState('disconnected');
        break;
      default:
        console.debug('[libp2p]', ev);
    }
  }

  /** Raw frame from Rust: [channel u16 BE][is_text u8][payload]. */
  private onFrame(buf: ArrayBuffer) {
    const view = new DataView(buf);
    const channel = view.getUint16(0);
    if (channel === AUDIO_FRAME_CHANNEL) {
      if (!this.player) return;
      if (this.player.frames++ === 0) console.info(`[libp2p] radio: first audio frame, context ${this.player.ctx.state}`);
      this.player.push(new Int16Array(buf.slice(3)));
      return;
    }
    const payload = buf.slice(3);
    this.channels.get(channel)?.deliver(view.getUint8(2) === 1 ? new TextDecoder().decode(payload) : payload);
  }
}

export const libp2p = new Libp2pLink();

/** Radio invite codes for libp2p mode: no answer code needed, listeners dial the broadcaster. */
const INVITE_PREFIX = 'lp2p:';

export const isLibp2pInvite = (code: string): boolean => code.trim().startsWith(INVITE_PREFIX);

export function encodeLibp2pInvite(info: Libp2pInfo): string {
  return INVITE_PREFIX + btoa(JSON.stringify({ peer: info.peerId, addrs: info.addrs }));
}

export function decodeLibp2pInvite(code: string): { peer: string; addrs: string[] } {
  const parsed = JSON.parse(atob(code.trim().slice(INVITE_PREFIX.length))) as { peer?: unknown; addrs?: unknown };
  if (typeof parsed.peer !== 'string' || !Array.isArray(parsed.addrs) || !parsed.addrs.every((a) => typeof a === 'string')) {
    throw new Error('That libp2p invite code is malformed');
  }
  return { peer: parsed.peer, addrs: parsed.addrs as string[] };
}
