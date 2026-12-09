// libp2p mode: Spore runs rtc-node (free-network/libp2p-rtc; src-tauri/src/rtc_node.rs fetches and
// starts it) and drives it over its WebSocket. Peers find each other by libp2p PeerId; a hint (their
// signed addresses) speeds that up. Channels look like RTCDataChannels to the rest of the app.
// Radio is Opus over a channel, en/decoded in Rust.
import { invoke } from '@tauri-apps/api/core';
import { ChannelTransport, RustDataChannel, startPcmPlayback, tapPcm } from './rtc';
import { RtcChannel, RtcNode } from './rtcNode';

/** Spore's data channels. The opener's first message is the channel's label; after that every
 * message has a leading type byte (1 text, 0 binary), since channels don't tell them apart. */
const P2P_PROTOCOL = '/spore/p2p/1';
/** Radio: listeners open it to the broadcaster, who sends one Opus packet per message. */
const RADIO_PROTOCOL = '/spore/radio/1';

export interface Libp2pSettings {
  /** Relay multiaddrs ending in /p2p/<id> to start from; the node picks relays to reserve on. */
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
 * is persistent, so this address is stable. It's also rtc-node's built-in bootstrap relay.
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
  /** Our signed addresses (`rtc1.…`) as of startup; `libp2p.hint` has the current one. */
  hint: string;
  warnings: string[];
}

export type ConnectionKind = { type: 'direct' } | { type: 'relayed'; relay: string } | { type: 'tor' };

/** Whether libp2p-rtc's nightly has an rtc-node build we don't have (sha256 digests). */
export interface RuntimeUpdate {
  installed: string | null;
  latest: string;
  /** When the latest build was published (ISO 8601). */
  latestBuilt: string;
  available: boolean;
}

/** rtc-node's `status`: what the network view draws. */
export interface Libp2pStatus {
  peer_id: string;
  connections: { peer: string; addr: string; kind: ConnectionKind; rtt_ms: number | null }[];
  /** Relays we hold a reservation on. */
  reservations: string[];
  /** Channel bytes per peer since the node started. */
  traffic: Record<string, { sent: number; received: number }>;
}

const decoder = new TextDecoder();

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
  private started: Promise<{ node: RtcNode; info: Libp2pInfo }> | null = null;
  private readonly channels = new Map<number, RtcChannel>();
  /** Called for channels remote peers open. */
  onChannel: ((dc: RTCDataChannel, peer: string, label: string) => void) | null = null;
  private player: { ctx: AudioContext; session: Libp2pRadioSession; channel: RtcChannel | null } | null = null;
  private broadcast: {
    users: number;
    stopTap: () => void;
    ready: Promise<unknown>;
    listeners: Set<RtcChannel>;
  } | null = null;

  private readonly transport: ChannelTransport = {
    send: (id, bytes, isText) => {
      const channel = this.channels.get(id);
      if (!channel) return Promise.reject(new Error(`Channel ${id} is closed`));
      const message = new Uint8Array(1 + bytes.byteLength);
      message[0] = isText ? 1 : 0;
      message.set(bytes, 1);
      return channel.write(message);
    },
    close: async (id) => this.channels.get(id)?.close(),
  };

  /** Starts rtc-node and connects to it (once; later calls return the same info). */
  start(): Promise<Libp2pInfo> {
    if (!this.started) {
      this.started = this.launch().catch((err) => {
        this.started = null;
        throw err;
      });
    }
    return this.started.then(({ info }) => info);
  }

  /** Our current hint: it changes as relays and addresses do. */
  get hint(): Promise<string> {
    return this.started ? this.started.then(({ node }) => node.hint) : this.start().then((info) => info.hint);
  }

  private async launch(): Promise<{ node: RtcNode; info: Libp2pInfo }> {
    const { url, warnings } = await invoke<{ url: string; warnings: string[] }>('rtc_node_start', {
      settings: getLibp2pSettings(),
      origin: window.location.origin,
    });
    for (const warning of warnings) console.warn('[libp2p]', warning);
    const node = await RtcNode.connect(url);
    node.addEventListener('close', () => {
      console.warn('[libp2p] connection to rtc-node closed');
      this.started = null; // the next start() reconnects (or restarts the node)
      this.player?.session.setState('disconnected');
    });
    node.addEventListener('node', (e) => console.debug('[libp2p]', (e as CustomEvent).detail));
    await node.register(P2P_PROTOCOL, (channel) => this.onIncoming(channel));
    await node.register(RADIO_PROTOCOL, (channel) => this.onListener(channel));
    console.info(`[libp2p] rtc-node ${node.peerId} ready`);
    return { node, info: { peerId: node.peerId, hint: node.hint, warnings } };
  }

  private async node(): Promise<RtcNode> {
    await this.start();
    return (await this.started!).node;
  }

  async stop(): Promise<void> {
    const started = this.started;
    this.started = null;
    this.stopPlayer();
    this.broadcast?.stopTap();
    this.broadcast = null;
    if (started) (await started.catch(() => null))?.node.close();
    await invoke('rtc_node_stop');
  }

  checkRuntimeUpdate(): Promise<RuntimeUpdate> {
    return invoke<RuntimeUpdate>('rtc_node_check_update');
  }

  /** Installs the latest rtc-node and restarts on it. Open channels and radio end. */
  async updateRuntime(): Promise<Libp2pInfo> {
    await invoke('rtc_node_update'); // stops the old node
    const old = this.started;
    this.started = null;
    if (old) (await old.catch(() => null))?.node.close();
    return this.start();
  }

  /** The node's connections and traffic; null if it isn't running. */
  async status(): Promise<Libp2pStatus | null> {
    if (!this.started) return null;
    return (await this.node()).status<Libp2pStatus>();
  }

  /** Opens a channel to `peer` (a libp2p PeerId); `hint` is optional. */
  async connect(peer: string, hint: string | undefined, label: string): Promise<RTCDataChannel> {
    const channel = await (await this.node()).open(peer, P2P_PROTOCOL, { hint });
    await channel.write(label);
    return this.adopt(channel, label);
  }

  private adopt(channel: RtcChannel, label: string): RTCDataChannel {
    const dc = new RustDataChannel(label, this.transport);
    dc.bind(channel.id);
    this.channels.set(channel.id, channel);
    channel.addEventListener('message', (e) => {
      const bytes = (e as CustomEvent<Uint8Array>).detail;
      if (!bytes.length) return console.warn(`[libp2p] dropping a message without a type byte from ${channel.peer}`);
      const payload = bytes.slice(1);
      dc.deliver(bytes[0] === 1 ? decoder.decode(payload) : payload.buffer);
    });
    // The peer is done with it: so are we (data channels don't half-close).
    channel.addEventListener('eof', () => channel.close());
    channel.addEventListener('closed', (e) => {
      const error = (e as CustomEvent).detail;
      if (error) console.warn(`[libp2p] channel to ${channel.peer} closed: ${error.code}: ${error.message}`);
      this.channels.delete(channel.id);
      dc.setState('closed');
    });
    dc.setState('open');
    return dc as unknown as RTCDataChannel;
  }

  /** A peer opened a data channel: its first message is the label. */
  private onIncoming(channel: RtcChannel) {
    channel.addEventListener(
      'message',
      (e) => {
        const label = decoder.decode((e as CustomEvent<Uint8Array>).detail);
        if (!this.onChannel) return channel.reset();
        this.onChannel(this.adopt(channel, label), channel.peer, label);
      },
      { once: true }
    );
  }

  /** A listener tuned in to our radio. */
  private onListener(channel: RtcChannel) {
    const broadcast = this.broadcast;
    if (!broadcast) {
      console.info(`[libp2p] radio: ${channel.peer} tried to tune in, but we're not broadcasting`);
      return channel.reset();
    }
    broadcast.listeners.add(channel);
    console.info(`[libp2p] radio: ${channel.peer} tuned in (${broadcast.listeners.size} listening)`);
    channel.addEventListener('closed', () => {
      broadcast.listeners.delete(channel);
      console.info(`[libp2p] radio: ${channel.peer} left`);
    });
  }

  /**
   * Broadcasts `stream` to every listener that tunes in; release with the returned function.
   * Call it from the click handler: the audio tap is created before the first await, because an
   * AudioContext created later starts suspended in WebKit and taps nothing.
   */
  acquireBroadcast(stream: MediaStream): Promise<() => void> {
    if (!this.broadcast) {
      const ready = this.start().then(() => invoke('radio_encode_start'));
      const listeners = new Set<RtcChannel>();
      // PCM taken before the node is ready waits for it, in order.
      const stopTap = tapPcm(stream, async (pcm) => {
        await ready;
        const packets = new Uint8Array(await invoke<ArrayBuffer>('radio_encode', pcm));
        const view = new DataView(packets.buffer);
        for (let at = 0; at < packets.length; ) {
          const len = view.getUint16(at);
          const packet = packets.subarray(at + 2, at + 2 + len);
          at += 2 + len;
          // A listener without credit is behind: drop this packet for them (live audio).
          for (const listener of listeners) listener.send(packet);
        }
      });
      this.broadcast = { users: 0, stopTap, ready, listeners };
    }
    const broadcast = this.broadcast;
    broadcast.users++;
    const release = () => {
      if (this.broadcast !== broadcast || --broadcast.users > 0) return;
      broadcast.stopTap();
      for (const listener of broadcast.listeners) listener.close();
      this.broadcast = null;
      void invoke('radio_encode_stop').catch((e) => console.error('[libp2p] stopping the broadcast failed:', e));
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
  async listenRadio(peer: string, hint?: string): Promise<{ session: Libp2pRadioSession; stream: MediaStream }> {
    this.stopPlayer();
    const { ctx, pcm, stream } = startPcmPlayback();
    const session = new Libp2pRadioSession(() => this.stopPlayer());
    const player: NonNullable<typeof this.player> = { ctx, session, channel: null };
    this.player = player;
    try {
      const node = await this.node();
      await invoke('radio_decode_reset');
      player.channel = await node.open(peer, RADIO_PROTOCOL, { hint });
    } catch (err) {
      this.stopPlayer();
      throw err;
    }
    if (this.player !== player) {
      player.channel.reset(); // stopped while connecting
      return { session, stream };
    }
    let packets = 0;
    let decoding: Promise<unknown> = Promise.resolve();
    player.channel.addEventListener('message', (e) => {
      const packet = (e as CustomEvent<Uint8Array>).detail;
      if (packets++ === 0) console.info(`[libp2p] radio: first packet, context ${ctx.state}`);
      decoding = decoding
        .then(() => invoke<ArrayBuffer>('radio_decode', packet))
        .then((frame) => this.player === player && pcm.push(new Int16Array(frame)))
        .catch((err) => console.error('[libp2p] dropping an undecodable radio packet:', err));
    });
    const ended = () => {
      console.info(`[libp2p] radio: ${peer}'s broadcast ended after ${packets} packets`);
      session.setState('disconnected');
    };
    player.channel.addEventListener('eof', ended);
    player.channel.addEventListener('closed', ended);
    return { session, stream };
  }

  private stopPlayer() {
    void this.player?.ctx.close();
    this.player?.channel?.reset();
    this.player = null;
  }
}

export const libp2p = new Libp2pLink();

/** Radio invite codes for libp2p mode: no answer code needed, listeners dial the broadcaster. */
const INVITE_PREFIX = 'lp2p:';

export const isLibp2pInvite = (code: string): boolean => code.trim().startsWith(INVITE_PREFIX);

export function encodeLibp2pInvite(peer: string, hint: string): string {
  return INVITE_PREFIX + btoa(JSON.stringify({ peer, hint }));
}

export function decodeLibp2pInvite(code: string): { peer: string; hint?: string } {
  const parsed = JSON.parse(atob(code.trim().slice(INVITE_PREFIX.length))) as { peer?: unknown; hint?: unknown };
  if (typeof parsed.peer !== 'string' || (parsed.hint !== undefined && typeof parsed.hint !== 'string')) {
    throw new Error('That libp2p invite code is malformed');
  }
  return { peer: parsed.peer, hint: parsed.hint as string | undefined };
}
