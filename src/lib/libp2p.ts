// libp2p mode: Spore runs rtc-node (free-network/libp2p-rtc; src-tauri/src/rtc_node.rs fetches and
// starts it) and drives it over its WebSocket. Peers find each other by libp2p PeerId; a hint (their
// signed addresses) speeds that up. Channels look like RTCDataChannels to the rest of the app.
// Radio is Opus, en/decoded in Rust: published once through a relay, which copies it to every
// listener (a replicator stream), with a channel per listener as the fallback.
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { ChannelTransport, RustDataChannel, startPcmPlayback, tapPcm, usingLibp2p } from './rtc';
import { RtcChannel, RtcNode } from './rtcNode';
import { encodeAudio, encodeLibp2pInvite, encodeMeta, parseRadioMessage, RADIO_PROTOCOL, RADIO_PROTOCOL_V2, type RadioMeta } from './libp2pRadio';
import { connectionState, start, step, type TunerEffect, type TunerEvent, type TunerState } from './radioTuner';

/** Spore's data channels. The opener's first message is the channel's label; after that every
 * message has a leading type byte (1 text, 0 binary), since channels don't tell them apart. */
const P2P_PROTOCOL = '/spore/p2p/1';
/** Relays the broadcast is uploaded to (each listener uses one, and moves to the other if it goes). */
const RADIO_RELAYS = 2;
/** How long starting a broadcast waits for a relay to take the stream. */
const PUBLISH_WAIT_MS = 10_000;

export interface Libp2pSettings {
  /** `builtin`: Spore runs (and updates) its own rtc-node. `local`: an rtc-node already running
   * on this machine, at `localNodeUrl`; its own settings (relays, relaying) are its own. */
  node: 'builtin' | 'local';
  /** The local node's protocol-v3 WebSocket. */
  localNodeUrl: string;
  /** Relay multiaddrs ending in /p2p/<id> to start from; the node picks relays to reserve on. */
  relays: string[];
  /** Relay (metered) for other peers when we're publicly reachable. */
  relayForOthers: boolean;
  /** Reach peers over Tor as the last resort, and be reachable at our onion address. */
  torFallback: boolean;
  /** An identity of our own that only uses Tor (a new peer id each start): peers and the
   * directory never learn our IP. */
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
export const DEFAULT_LOCAL_NODE = 'ws://127.0.0.1:7700/v3';
const DEFAULT_SETTINGS: Libp2pSettings = {
  node: 'builtin',
  localNodeUrl: DEFAULT_LOCAL_NODE,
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

export function usingLocalNode(): boolean {
  return getLibp2pSettings().node === 'local';
}

/** `ws://host:port/v3` → `http://host:port/`: the node's admin interface and approval pages. */
function httpBase(url: string): string {
  const parsed = new URL(url);
  return `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}/`;
}

/** Connects to an rtc-node the user runs. The first time (or after they revoked us), its user
 * allows Spore on the node's approval page, which opens in the system browser; the token it
 * gives is kept for next time. */
async function connectLocal(url: string, tor: boolean, onionOnly: boolean): Promise<RtcNode> {
  const key = `spore_rtc_node_token:${url}`;
  const node = await RtcNode.connect(url, {
    tor,
    onionOnly,
    token: localStorage.getItem(key) ?? undefined,
    onPermission: (ui) => {
      console.info('[libp2p] asking the local rtc-node for permission:', ui);
      void openUrl(ui).catch((err) => console.error('[libp2p] opening the approval page failed:', err));
    },
  });
  if (node.tokenRejected) localStorage.removeItem(key);
  if (node.token) localStorage.setItem(key, node.token);
  return node;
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

/** Whether libp2p-rtc's nightly has an rtc-node build we don't have (sha256 digests). */
export interface RuntimeUpdate {
  installed: string | null;
  latest: string;
  /** When the latest build was published (ISO 8601). */
  latestBuilt: string;
  available: boolean;
}

/** The parts of rtc-node's `status` that reachability() reads. */
interface NodeStatus {
  connections: unknown[];
  /** Relays we hold a reservation on: peers reach us through them. */
  reservations: string[];
  /** Whether we relay for others, which the node does only while a public address is confirmed. */
  relaying: boolean;
}

/** How peers reach us: `public` (a confirmed public address), `relayed` (through relays, or only
 * by our own outbound connections), `disconnected` (no connections, or the node isn't running). */
export type Reachability = 'public' | 'relayed' | 'disconnected';

const decoder = new TextDecoder();

/** How long a relay listener waits before telling the broadcaster it's listening again. */
const PRESENCE_RETRY_MS = 10_000;
/** A relayed radio stream that brings no packet for this long is taken as lost (the tuner tries the broadcaster). */
const RELAY_SILENCE_MS = 8_000;

/** Per-listener radio packet counts, logged when the listener leaves. */
const radioStats = new WeakMap<RtcChannel, { sent: number; dropped: number }>();

/** A connection-state-shaped handle for radio sessions, so the radio UI treats both backends alike.
 * Listener side, it also fires `station` (detail: RadioMeta) when the station's metadata arrives. */
export class Libp2pRadioSession extends EventTarget {
  /** The libp2p PeerId on the other end, once a channel is up. */
  peer: string | null = null;
  /** Broadcaster side: whether the listener gets the audio from the relay, not from us. */
  relayed = false;
  constructor(
    private readonly onClose: () => void,
    public connectionState: RTCPeerConnectionState = 'connected'
  ) {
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

interface Broadcast {
  users: number;
  stopTap: () => void;
  ready: Promise<unknown>;
  /** Listeners we send packets to ourselves. */
  listeners: Set<RtcChannel>;
  /** Listeners on the relayed stream: told its new ticket when it moves. */
  presence: Set<RtcChannel>;
  /** The relayed stream, if a relay took it. */
  stream: { channel: RtcChannel; ticket: string } | null;
}

/**
 * A radio listener, known by its PeerId (libp2p authenticates it): from its channel to us, or
 * from the relay saying it subscribed. It's listening while either is up.
 */
interface RadioListener {
  session: Libp2pRadioSession;
  /** Its latest channel: audio from us, or presence when it's on the relay. */
  channel: RtcChannel | null;
  channelUp: boolean;
  /** Subscribed on our relay, by the relay's word (relays from before that never say). */
  subscribed: boolean;
}

/** Brings a listener's session up to date: connected while it's subscribed or its channel is up. */
function refreshListener(listener: RadioListener, presence: Set<RtcChannel>) {
  const { session } = listener;
  session.relayed = listener.subscribed || (listener.channel !== null && presence.has(listener.channel));
  session.connectionState = listener.subscribed || listener.channelUp ? 'connected' : 'disconnected';
  // Even if the state is the same: the route may have changed.
  session.dispatchEvent(new Event('connectionstatechange'));
}

class Libp2pLink {
  private started: Promise<{ node: RtcNode; info: Libp2pInfo }> | null = null;
  private readonly channels = new Map<number, RtcChannel>();
  /** Radio listeners by PeerId. */
  private readonly radioListeners = new Map<string, RadioListener>();
  /** Our station's metadata as a radio/2 message, once RadioView set it. */
  private radioMeta: Uint8Array | null = null;
  /** Called with each new radio listener (a PeerId we haven't seen in this broadcast). */
  onRadioListener: ((peer: string, session: Libp2pRadioSession) => void) | null = null;
  /** Called for channels remote peers open. */
  onChannel: ((dc: RTCDataChannel, peer: string, label: string) => void) | null = null;
  /** Our addresses AutoNAT confirmed reachable from outside (`reachability` node events). */
  private readonly publicAddrs = new Set<string>();
  private player: {
    ctx: AudioContext;
    session: Libp2pRadioSession;
    channel: RtcChannel | null;
    sub: RtcChannel | null;
    /** Aborted when this tune-in stops: late events and callbacks check it. */
    tuning: AbortController;
  } | null = null;
  private broadcast: Broadcast | null = null;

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
    const settings = getLibp2pSettings();
    const { torFallback: tor, onionOnly } = settings;
    let node: RtcNode;
    let warnings: string[] = [];
    if (settings.node === 'local') {
      node = await connectLocal(settings.localNodeUrl, tor, onionOnly);
    } else {
      const started = await invoke<{ url: string; token: string; warnings: string[] }>('rtc_node_start', {
        settings,
        origin: window.location.origin,
      });
      warnings = started.warnings;
      node = await RtcNode.connect(started.url, { token: started.token, tor, onionOnly });
    }
    for (const warning of warnings) console.warn('[libp2p]', warning);
    node.addEventListener('close', () => {
      console.warn('[libp2p] connection to rtc-node closed');
      this.started = null; // the next start() reconnects (or restarts the node)
      this.player?.session.setState('disconnected');
    });
    this.publicAddrs.clear();
    node.addEventListener('node', (e) => {
      const event = (e as CustomEvent).detail;
      console.debug('[libp2p]', event);
      if (event?.type === 'reachability') {
        if (event.reachable) this.publicAddrs.add(event.addr);
        else this.publicAddrs.delete(event.addr);
      }
    });
    await node.register(P2P_PROTOCOL, (channel) => this.onIncoming(channel));
    // Live: a listener that's behind loses our oldest packets, not the newest, and hears of it.
    await node.register(RADIO_PROTOCOL, (channel) => this.onListener(channel), { framing: 'live' });
    await node.register(RADIO_PROTOCOL_V2, (channel) => this.onListener(channel), { framing: 'live' });
    console.info(`[libp2p] rtc-node ${node.peerId} ready`);
    return { node, info: { peerId: node.peerId, hint: node.hint, warnings } };
  }

  /** How peers reach us right now. Doesn't start the node: not running is `disconnected`. */
  async reachability(): Promise<Reachability> {
    const started = this.started && (await this.started.catch(() => null));
    if (!started) return 'disconnected';
    const status = await started.node.status<NodeStatus>();
    if (status.relaying || this.publicAddrs.size > 0) return 'public';
    return status.connections.length > 0 ? 'relayed' : 'disconnected';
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
    if (!usingLocalNode()) await invoke('rtc_node_stop');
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

  /** The node's connection graph as SVG, rendered by rtc-node; null if it isn't running. */
  async graphSvg(): Promise<string | null> {
    if (!this.started) return null;
    const node = await this.node();
    return usingLocalNode() ? node.graph() : invoke<string>('rtc_node_graph_svg');
  }

  /** Opens rtc-node's own admin web UI in the system browser. */
  async openAdmin(): Promise<void> {
    await this.node();
    if (usingLocalNode()) await openUrl(httpBase(getLibp2pSettings().localNodeUrl));
    else await invoke('rtc_node_open_admin');
  }

  /** The multiaddrs the node listens on and is reachable at; null if it isn't running, or isn't
   * Spore's own (a local node's admin API isn't Spore's to read; its interface shows them). */
  async addrs(): Promise<string[] | null> {
    if (!this.started || usingLocalNode()) return null;
    await this.node();
    return invoke<string[]>('rtc_node_addrs');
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
      const handled = dc.deliver(bytes[0] === 1 ? decoder.decode(payload) : payload.buffer);
      if (handled instanceof Promise) channel.hold(handled);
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

  /** The station's invite: anyone with it can tune in, each with a ticket of their own. */
  async stationInvite(): Promise<string> {
    if (!this.broadcast) throw new Error('Not broadcasting');
    await this.broadcast.ready;
    const { peerId } = await this.start();
    return encodeLibp2pInvite(peerId, await this.hint, this.broadcast?.stream?.ticket ?? null);
  }

  /** The listener with PeerId `peer`, added if it's new. Closing its session drops it. */
  private radioListener(peer: string): RadioListener {
    const known = this.radioListeners.get(peer);
    if (known) return known;
    const listener: RadioListener = {
      session: new Libp2pRadioSession(() => {
        listener.channel?.reset();
        if (this.radioListeners.get(peer) === listener) this.radioListeners.delete(peer);
      }, 'connecting'),
      channel: null,
      channelUp: false,
      subscribed: false,
    };
    listener.session.peer = peer;
    this.radioListeners.set(peer, listener);
    this.onRadioListener?.(peer, listener.session);
    return listener;
  }

  /**
   * A listener opened a radio channel: its first message is its ticket, which we don't need
   * (the PeerId says who it is) but Spore from before listener-made tickets does.
   */
  private onListener(channel: RtcChannel) {
    const broadcast = this.broadcast;
    if (!broadcast) {
      console.info(`[libp2p] radio: ${channel.peer} tried to tune in, but we're not broadcasting`);
      return channel.reset();
    }
    channel.addEventListener(
      'message',
      (e) => {
        const [ticket, mode] = decoder.decode((e as CustomEvent<Uint8Array>).detail).split(' ');
        if (!ticket || this.broadcast !== broadcast) return channel.reset();
        const listener = this.radioListener(channel.peer);
        listener.channel?.reset(); // tuned in again: the new channel replaces the old one
        listener.channel = channel;
        listener.channelUp = true;
        const stats = { sent: 0, dropped: 0 };
        radioStats.set(channel, stats);
        const relayed = mode === 'stream';
        (relayed ? broadcast.presence : broadcast.listeners).add(channel);
        refreshListener(listener, broadcast.presence);
        // Relayed listeners get metadata from the stream's header instead.
        if (!relayed && channel.protocol === RADIO_PROTOCOL_V2 && this.radioMeta) channel.write(this.radioMeta).catch(() => {});
        const listening = broadcast.listeners.size + broadcast.presence.size;
        console.info(`[libp2p] radio: ${channel.peer} tuned in${relayed ? ' through the relay' : ''} (${listening} listening)`);
        const current = () => listener.channel === channel;
        const up = (on: boolean) => {
          if (!current()) return;
          listener.channelUp = on;
          refreshListener(listener, broadcast.presence);
        };
        channel.addEventListener('stalled', () => up(false));
        channel.addEventListener('resumed', () => up(true));
        channel.addEventListener('closed', () => {
          // Dropped = no credit from the node: the listener is behind, or the channel never got going.
          console.info(`[libp2p] radio: ${channel.peer} left (sent ${stats.sent} packets, dropped ${stats.dropped}, credit ${channel.credit})`);
          up(false);
          broadcast.listeners.delete(channel);
          broadcast.presence.delete(channel);
          if (current()) listener.channel = null;
        });
      },
      { once: true }
    );
  }

  /**
   * Broadcasts `stream` to every listener that tunes in; release with the returned function.
   * Call it from the click handler: the audio tap is created before the first await, because an
   * AudioContext created later starts suspended in WebKit and taps nothing.
   */
  acquireBroadcast(stream: MediaStream): Promise<() => void> {
    if (!this.broadcast) {
      const created: Broadcast = {
        users: 0,
        stopTap: () => {},
        // Invites made once it's ready carry the relayed stream's ticket, if a relay took it
        // within PUBLISH_WAIT_MS (later invites do if it takes longer).
        ready: this.start()
          .then(() => invoke('radio_encode_start'))
          .then(() => Promise.race([this.publishStream(created), new Promise((r) => setTimeout(r, PUBLISH_WAIT_MS))])),
        listeners: new Set(),
        presence: new Set(),
        stream: null,
      };
      // PCM taken before the node is ready waits for it, in order.
      created.stopTap = tapPcm(stream, async (pcm) => {
        await created.ready;
        const packets = new Uint8Array(await invoke<ArrayBuffer>('radio_encode', pcm));
        const view = new DataView(packets.buffer);
        for (let at = 0; at < packets.length; ) {
          const len = view.getUint16(at);
          const packet = packets.subarray(at + 2, at + 2 + len);
          at += 2 + len;
          // Without credit the relay is behind: drop the packet (live audio). The relay drops
          // the oldest ones for listeners who are.
          const message = encodeAudio(packet);
          created.stream?.channel.send(message);
          // Live channels hand credit straight back; the node drops a slow listener's oldest packets.
          for (const listener of created.listeners) {
            const stats = radioStats.get(listener);
            const sent = listener.send(listener.protocol === RADIO_PROTOCOL_V2 ? message : packet);
            if (stats) stats[sent ? 'sent' : 'dropped']++;
          }
        }
      });
      this.broadcast = created;
    }
    const broadcast = this.broadcast;
    broadcast.users++;
    const release = () => {
      if (this.broadcast !== broadcast || --broadcast.users > 0) return;
      broadcast.stopTap();
      for (const listener of [...broadcast.listeners, ...broadcast.presence]) listener.close();
      broadcast.stream?.channel.close();
      this.broadcast = null;
      for (const { session } of this.radioListeners.values()) session.setState('closed');
      this.radioListeners.clear();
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
   * The station's name, genre, DJ and title for radio/2 listeners: the relayed stream's header,
   * which relays send each new subscriber first and current ones when it changes, and a message
   * to each direct listener. Metadata like the last isn't sent again. Kept across broadcasts.
   */
  setRadioMetadata(meta: RadioMeta): void {
    const message = encodeMeta(meta);
    const last = this.radioMeta;
    if (last && last.length === message.length && last.every((byte, i) => byte === message[i])) return;
    this.radioMeta = message;
    const broadcast = this.broadcast;
    if (!broadcast) return;
    if (broadcast.stream) this.setStreamHeader(broadcast.stream.channel, message);
    for (const listener of broadcast.listeners) {
      if (listener.protocol === RADIO_PROTOCOL_V2) listener.write(message).catch(() => {});
    }
  }

  private setStreamHeader(channel: RtcChannel, message: Uint8Array) {
    channel.setHeader(message).catch((err) => console.warn("[libp2p] radio: the relay didn't take the station's metadata:", err));
  }

  /** Publishes the broadcast through a relay. Without one, listeners tune in directly. */
  private async publishStream(broadcast: Broadcast): Promise<void> {
    try {
      // Two relays where there are: listeners switch to the other by themselves if one goes away.
      // With one, it carries the stream alone and the node keeps looking for a second.
      const { channel, ticket } = await (await this.node()).publish({ relays: RADIO_RELAYS });
      if (this.broadcast !== broadcast) return channel.close();
      const published = { channel, ticket };
      broadcast.stream = published;
      console.info('[libp2p] radio: a relay carries the broadcast');
      if (this.radioMeta) this.setStreamHeader(channel, this.radioMeta);
      channel.addEventListener('ticket', (e) => {
        published.ticket = (e as CustomEvent<string>).detail;
        console.info('[libp2p] radio: the broadcast moved to another relay');
        for (const listener of broadcast.presence) listener.send(published.ticket);
      });
      // Who listens on the relay, from relays that say.
      const subscribed = (on: boolean) => (e: Event) => {
        if (this.broadcast !== broadcast) return;
        const peer = (e as CustomEvent<string>).detail;
        const listener = on ? this.radioListener(peer) : this.radioListeners.get(peer);
        if (!listener) return;
        listener.subscribed = on;
        refreshListener(listener, broadcast.presence);
      };
      channel.addEventListener('subscribed', subscribed(true));
      channel.addEventListener('unsubscribed', subscribed(false));
      channel.addEventListener('closed', (e) => {
        const error = (e as CustomEvent).detail;
        if (error) console.warn(`[libp2p] radio: the relayed stream ended: ${error.code}: ${error.message}`);
        if (broadcast.stream === published) broadcast.stream = null;
        for (const listener of this.radioListeners.values()) {
          if (!listener.subscribed) continue;
          listener.subscribed = false;
          refreshListener(listener, broadcast.presence);
        }
      });
    } catch (err) {
      console.warn('[libp2p] radio: no relay took the broadcast; listeners tune in directly:', err);
    }
  }

  /**
   * Tunes in to a broadcaster; resolves to the playing audio once it's tuned in. With
   * `streamTicket`, through the relay that carries the broadcast, falling back to a channel to the
   * broadcaster (radioTuner.ts decides; this runs its effects). `v2`: the broadcaster speaks radio/2
   * (its invite says so), so messages are typed and carry metadata. Call it from the click
   * handler: the playback AudioContext is created before the first await (see acquireBroadcast).
   */
  async listenRadio(
    peer: string,
    hint: string | undefined,
    ticket: string,
    streamTicket?: string,
    v2 = false
  ): Promise<{ session: Libp2pRadioSession; stream: MediaStream }> {
    const protocol = v2 ? RADIO_PROTOCOL_V2 : RADIO_PROTOCOL;
    this.stopPlayer();
    const { ctx, pcm, stream } = startPcmPlayback();
    const tuning = new AbortController();
    const session = new Libp2pRadioSession(() => dispatch({ type: 'stopped' }), 'connecting');
    const player: NonNullable<typeof this.player> = { ctx, session, channel: null, sub: null, tuning };
    this.player = player;
    let packets = 0;
    let lost = 0;
    let stalled = false;
    let lastPacket = Date.now();
    let decoding: Promise<unknown> = Promise.resolve();
    let tuner: TunerState = { kind: 'connecting' };
    // Resolves (or rejects) once the first channel is up, or tuning in ends without one.
    let tunedIn!: { resolve: () => void; reject: (err: Error) => void };
    const tuned = new Promise<void>((resolve, reject) => (tunedIn = { resolve, reject }));

    const station = (meta: RadioMeta) => !tuning.signal.aborted && session.dispatchEvent(new CustomEvent('station', { detail: meta }));
    const onHeader = (e: Event) => {
      const parsed = parseRadioMessage((e as CustomEvent<Uint8Array>).detail);
      if (parsed && 'meta' in parsed) station(parsed.meta);
    };
    const decode = (e: Event) => {
      let packet = (e as CustomEvent<Uint8Array>).detail;
      if (v2) {
        const parsed = parseRadioMessage(packet);
        if (!parsed) return console.warn('[libp2p] radio: dropping a message of a type we don\'t know');
        if ('meta' in parsed) return station(parsed.meta);
        packet = parsed.audio;
      }
      lastPacket = Date.now();
      if (packets++ === 0) console.info(`[libp2p] radio: first packet, context ${ctx.state}`);
      decoding = decoding
        .then(() => invoke<ArrayBuffer>('radio_decode', packet))
        .then((frame) => !tuning.signal.aborted && pcm.push(new Int16Array(frame)))
        .catch((err) => console.error('[libp2p] dropping an undecodable radio packet:', err));
    };
    const why = (e: Event) => {
      const error = (e as CustomEvent<{ code: string; message: string } | null>).detail;
      return error ? `${error.code}: ${error.message}` : e.type;
    };
    const showState = () => session.setState(connectionState(tuner, stalled));

    const dispatch = (event: TunerEvent) => {
      const next = step(tuner, event);
      if (next.state !== tuner) console.info(`[libp2p] radio: ${tuner.kind} → ${next.state.kind} (${event.type}${'why' in event ? `: ${event.why}` : ''})`);
      tuner = next.state;
      for (const effect of next.effects) run(effect);
      showState();
      if (tuner.kind === 'relayed' || tuner.kind === 'direct') tunedIn.resolve();
      if (tuner.kind === 'ended') tunedIn.reject(new Error(`tuning in failed: ${tuner.why}`));
    };
    const run = (effect: TunerEffect) => {
      switch (effect.type) {
        case 'subscribe':
          return void subscribe(effect.ticket).catch((err) => dispatch({ type: 'relay_failed', why: String(err) }));
        case 'open_direct':
          return void direct().catch((err) => dispatch({ type: 'direct_failed', why: String(err) }));
        case 'presence':
          return presence();
        case 'drop_relay':
          player.sub?.reset();
          player.sub = null;
          return;
        case 'teardown':
          if (tuner.kind === 'ended') console.info(`[libp2p] radio: ${peer}'s broadcast ended after ${packets} packets (${lost} lost)`);
          if (this.player === player) this.stopPlayer();
          return;
      }
    };

    const node = await this.node().catch((err) => {
      this.stopPlayer();
      throw err;
    });

    // The broadcaster sends us the packets itself.
    const direct = async () => {
      const channel = await node.open(peer, protocol, { hint });
      await channel.write(ticket);
      if (tuning.signal.aborted) return channel.reset();
      player.channel?.reset();
      player.channel = channel;
      const current = () => player.channel === channel;
      channel.addEventListener('message', decode);
      channel.addEventListener('gap', (e) => (lost += (e as CustomEvent<number>).detail));
      channel.addEventListener('stalled', () => current() && ((stalled = true), showState()));
      channel.addEventListener('resumed', () => current() && ((stalled = false), showState()));
      const gone = (e: Event) => current() && dispatch({ type: 'direct_lost', why: why(e) });
      channel.addEventListener('eof', gone);
      channel.addEventListener('closed', gone);
      dispatch({ type: 'direct_up' });
    };
    // A relay copies the broadcast to us.
    const subscribe = async (streamTicket: string) => {
      const sub = await node.subscribe(streamTicket);
      if (tuning.signal.aborted) return sub.reset();
      player.sub?.reset();
      player.sub = sub;
      const current = () => player.sub === sub;
      sub.addEventListener('message', decode);
      sub.addEventListener('header', onHeader);
      sub.addEventListener('gap', (e) => (lost += (e as CustomEvent<number>).detail));
      // Any end of the relayed stream, clean or not: the tuner tries the broadcaster.
      const gone = (e: Event) => current() && dispatch({ type: 'relay_lost', why: why(e) });
      sub.addEventListener('eof', gone);
      sub.addEventListener('closed', gone);
      dispatch({ type: 'relay_up' });
    };
    // Tells the broadcaster we're listening (it counts us by this channel), and brings the
    // stream's new ticket when it moves relays. Audio doesn't depend on it, so it's retried
    // quietly while we're on the relay: the broadcaster may not be reachable yet.
    const presence = (): void => {
      if (tuning.signal.aborted || tuner.kind !== 'relayed') return;
      const retry = () => setTimeout(presence, PRESENCE_RETRY_MS);
      node
        .open(peer, protocol, { hint })
        .then(async (channel) => {
          await channel.write(`${ticket} stream`);
          if (tuning.signal.aborted || tuner.kind !== 'relayed') return channel.reset();
          player.channel = channel;
          channel.addEventListener('message', (e) => dispatch({ type: 'moved', ticket: decoder.decode((e as CustomEvent<Uint8Array>).detail) }));
          channel.addEventListener('closed', () => {
            if (player.channel !== channel) return; // replaced, e.g. by tuning in directly
            player.channel = null;
            retry();
          });
        })
        .catch((err) => {
          console.warn("[libp2p] radio: can't reach the broadcaster, so it doesn't count us; listening through the relay, retrying:", err);
          retry();
        });
    };

    // A relay that dies without a word (its machine gone) leaves the subscription waiting for transport timeouts,
    // minutes of silence: radio sends a packet every 20 ms, so a relayed stream silent this long counts as lost.
    const watchdog = setInterval(() => {
      if (tuning.signal.aborted) return clearInterval(watchdog);
      if (tuner.kind === 'relayed' && Date.now() - lastPacket > RELAY_SILENCE_MS) {
        lastPacket = Date.now();
        dispatch({ type: 'relay_lost', why: `no audio for ${RELAY_SILENCE_MS / 1000} s` });
      }
    }, 1000);
    tuning.signal.addEventListener('abort', () => clearInterval(watchdog));

    try {
      await invoke('radio_decode_reset');
      for (const effect of start(streamTicket).effects) run(effect);
      await tuned;
      session.peer = peer;
    } catch (err) {
      if (this.player === player) this.stopPlayer();
      throw err;
    }
    return { session, stream };
  }

  private stopPlayer() {
    this.player?.tuning.abort();
    void this.player?.ctx.close();
    this.player?.channel?.reset();
    this.player?.sub?.reset();
    this.player = null;
  }
}

export const libp2p = new Libp2pLink();

// Switching backend reloads only the webview; rtc-node, a Rust-side child process, outlives it.
// Outside libp2p mode, stop one left over from before the switch (lp2p: radio invites restart it).
// Not in libp2p mode, or using a local node: Spore's own node (left from before a reload) stops.
if (!usingLibp2p() || usingLocalNode()) void invoke('rtc_node_stop').catch((err) => console.warn('[libp2p] stopping rtc-node failed:', err));
