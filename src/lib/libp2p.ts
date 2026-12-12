// libp2p mode: Spore runs rtc-node (free-network/libp2p-rtc; src-tauri/src/rtc_node.rs fetches and
// starts it) and drives it over its WebSocket. Peers find each other by libp2p PeerId; a hint (their
// signed addresses) speeds that up. Channels look like RTCDataChannels to the rest of the app.
// Radio is Opus, en/decoded in Rust: published once through a relay, which copies it to every
// listener (a replicator stream), with a channel per listener as the fallback.
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { ChannelTransport, RustDataChannel, startPcmPlayback, tapPcm, usingLibp2p } from './rtc';
import { RtcChannel, RtcNode } from './rtcNode';

/** Spore's data channels. The opener's first message is the channel's label; after that every
 * message has a leading type byte (1 text, 0 binary), since channels don't tell them apart. */
const P2P_PROTOCOL = '/spore/p2p/1';
/** Radio: listeners open it to the broadcaster and send their invite's ticket; the broadcaster
 * then sends one Opus packet per message. A listener on the relayed stream sends `<ticket> stream`
 * instead: then the channel only tells the broadcaster it's there, and the broadcaster sends the
 * stream's new ticket on it when the stream moves to another relay. */
const RADIO_PROTOCOL = '/spore/radio/1';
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

/** rtc-node's `status`: what the network view draws. */
const decoder = new TextDecoder();

/** Per-listener radio packet counts, logged when the listener leaves. */
const radioStats = new WeakMap<RtcChannel, { sent: number; dropped: number }>();

/** A connection-state-shaped handle for radio sessions, so the radio UI treats both backends alike. */
export class Libp2pRadioSession extends EventTarget {
  /** The libp2p PeerId on the other end, once a channel is up. */
  peer: string | null = null;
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

class Libp2pLink {
  private started: Promise<{ node: RtcNode; info: Libp2pInfo }> | null = null;
  private readonly channels = new Map<number, RtcChannel>();
  /** Radio invites by ticket: each tracks the listener's channel once they tune in. */
  private readonly invites = new Map<string, { session: Libp2pRadioSession; channel: RtcChannel | null }>();
  /** Called for channels remote peers open. */
  onChannel: ((dc: RTCDataChannel, peer: string, label: string) => void) | null = null;
  private player: { ctx: AudioContext; session: Libp2pRadioSession; channel: RtcChannel | null; sub: RtcChannel | null } | null = null;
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

  /**
   * A listener's handle for one invite, following their actual channel: connecting until they
   * tune in with the invite's ticket, disconnected while the connection is lost (or they left),
   * connected again once it resumes. Closing it drops the listener and `release`s the broadcast.
   */
  inviteListener(release: () => void): { session: Libp2pRadioSession; ticket: string } {
    const ticket = crypto.randomUUID();
    const invite = {
      session: new Libp2pRadioSession(() => {
        invite.channel?.reset();
        this.invites.delete(ticket);
        release();
      }, 'connecting'),
      channel: null as RtcChannel | null,
    };
    this.invites.set(ticket, invite);
    return { session: invite.session, ticket };
  }

  /** A listener opened a radio channel: its first message is an invite's ticket. */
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
        const invite = this.invites.get(ticket);
        if (!invite || this.broadcast !== broadcast) {
          console.info(`[libp2p] radio: ${channel.peer} tuned in without a current invite`);
          return channel.reset();
        }
        const { session } = invite;
        invite.channel?.reset(); // tuned in again: the new channel replaces the old one
        invite.channel = channel;
        session.peer = channel.peer;
        const stats = { sent: 0, dropped: 0 };
        radioStats.set(channel, stats);
        const relayed = mode === 'stream';
        (relayed ? broadcast.presence : broadcast.listeners).add(channel);
        session.setState('connected');
        const listening = broadcast.listeners.size + broadcast.presence.size;
        console.info(`[libp2p] radio: ${channel.peer} tuned in${relayed ? ' through the relay' : ''} (${listening} listening)`);
        const current = () => invite.channel === channel;
        channel.addEventListener('stalled', () => current() && session.setState('disconnected'));
        channel.addEventListener('resumed', () => current() && session.setState('connected'));
        channel.addEventListener('closed', () => {
          broadcast.listeners.delete(channel);
          broadcast.presence.delete(channel);
          // Dropped = no credit from the node: the listener is behind, or the channel never got going.
          console.info(`[libp2p] radio: ${channel.peer} left (sent ${stats.sent} packets, dropped ${stats.dropped}, credit ${channel.credit})`);
          if (!current()) return;
          invite.channel = null;
          session.setState('disconnected');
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
          created.stream?.channel.send(packet);
          // A listener without credit is behind: drop this packet for them.
          for (const listener of created.listeners) {
            const stats = radioStats.get(listener);
            if (stats) stats[listener.send(packet) ? 'sent' : 'dropped']++;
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

  /** Publishes the broadcast through a relay. Without one, listeners tune in directly. */
  private async publishStream(broadcast: Broadcast): Promise<void> {
    try {
      const { channel, ticket } = await (await this.node()).publish();
      if (this.broadcast !== broadcast) return channel.close();
      const published = { channel, ticket };
      broadcast.stream = published;
      console.info('[libp2p] radio: a relay carries the broadcast');
      channel.addEventListener('ticket', (e) => {
        published.ticket = (e as CustomEvent<string>).detail;
        console.info('[libp2p] radio: the broadcast moved to another relay');
        for (const listener of broadcast.presence) listener.send(published.ticket);
      });
      channel.addEventListener('closed', (e) => {
        const error = (e as CustomEvent).detail;
        if (error) console.warn(`[libp2p] radio: the relayed stream ended: ${error.code}: ${error.message}`);
        if (broadcast.stream === published) broadcast.stream = null;
      });
    } catch (err) {
      console.warn('[libp2p] radio: no relay took the broadcast; listeners tune in directly:', err);
    }
  }

  /** The relayed stream's ticket, for invites; null if listeners have to tune in directly. */
  get radioStream(): string | null {
    return this.broadcast?.stream?.ticket ?? null;
  }

  /**
   * Tunes in to a broadcaster; resolves to the playing audio. With `streamTicket`, through the
   * relay that carries the broadcast, falling back to a channel to the broadcaster. Call it from
   * the click handler: the playback AudioContext is created before the first await (see
   * acquireBroadcast).
   */
  async listenRadio(
    peer: string,
    hint: string | undefined,
    ticket: string,
    streamTicket?: string
  ): Promise<{ session: Libp2pRadioSession; stream: MediaStream }> {
    this.stopPlayer();
    const { ctx, pcm, stream } = startPcmPlayback();
    const session = new Libp2pRadioSession(() => this.stopPlayer());
    const player: NonNullable<typeof this.player> = { ctx, session, channel: null, sub: null };
    this.player = player;
    let packets = 0;
    let lost = 0;
    let decoding: Promise<unknown> = Promise.resolve();
    const decode = (e: Event) => {
      const packet = (e as CustomEvent<Uint8Array>).detail;
      if (packets++ === 0) console.info(`[libp2p] radio: first packet, context ${ctx.state}`);
      decoding = decoding
        .then(() => invoke<ArrayBuffer>('radio_decode', packet))
        .then((frame) => this.player === player && pcm.push(new Int16Array(frame)))
        .catch((err) => console.error('[libp2p] dropping an undecodable radio packet:', err));
    };
    const ended = () => {
      console.info(`[libp2p] radio: ${peer}'s broadcast ended after ${packets} packets (${lost} lost on the relay)`);
      session.setState('disconnected');
    };
    const node = await this.node().catch((err) => {
      this.stopPlayer();
      throw err;
    });

    // The broadcaster sends us the packets itself.
    const direct = async () => {
      const channel = await node.open(peer, RADIO_PROTOCOL, { hint });
      await channel.write(ticket);
      if (this.player !== player) return channel.reset(); // stopped while connecting
      player.channel?.reset();
      player.channel = channel;
      channel.addEventListener('message', decode);
      channel.addEventListener('stalled', () => session.setState('disconnected'));
      channel.addEventListener('resumed', () => session.setState('connected'));
      channel.addEventListener('eof', ended);
      channel.addEventListener('closed', ended);
    };
    // A relay copies the broadcast to us; if that breaks for good, tune in directly.
    const subscribe = async (streamTicket: string) => {
      const sub = await node.subscribe(streamTicket);
      if (this.player !== player) return sub.reset();
      player.sub?.reset();
      player.sub = sub;
      session.setState('connected');
      sub.addEventListener('message', decode);
      sub.addEventListener('gap', (e) => (lost += (e as CustomEvent<number>).detail));
      sub.addEventListener('eof', ended);
      sub.addEventListener('closed', (e) => {
        const error = (e as CustomEvent).detail;
        if (!error || player.sub !== sub || this.player !== player) return;
        console.warn(`[libp2p] radio: the relayed stream broke (${error.message}); tuning in directly`);
        player.sub = null;
        session.setState('connecting');
        direct().catch((err) => {
          console.warn('[libp2p] radio: tuning in directly failed too:', err);
          session.setState('disconnected');
        });
      });
    };

    try {
      await invoke('radio_decode_reset');
      if (streamTicket) {
        await subscribe(streamTicket).catch((err) => console.warn('[libp2p] radio: the relayed stream failed, tuning in directly:', err));
      }
      if (!player.sub) await direct();
      session.peer = peer;
    } catch (err) {
      this.stopPlayer();
      throw err;
    }
    if (player.sub) {
      // Tells the broadcaster we're listening, and brings the stream's new ticket when it moves
      // relays. Audio doesn't depend on it.
      node
        .open(peer, RADIO_PROTOCOL, { hint })
        .then(async (channel) => {
          await channel.write(`${ticket} stream`);
          if (this.player !== player || !player.sub) return channel.reset();
          player.channel = channel;
          channel.addEventListener('message', (e) => {
            const moved = decoder.decode((e as CustomEvent<Uint8Array>).detail);
            subscribe(moved).catch((err) => console.warn('[libp2p] radio: following the stream to its new relay failed:', err));
          });
        })
        .catch((err) => console.info("[libp2p] radio: can't reach the broadcaster; listening through the relay only:", err));
    }
    return { session, stream };
  }

  private stopPlayer() {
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

/** Radio invite codes for libp2p mode: no answer code needed. `stream`, the relayed stream's
 * ticket, is optional: without it (or from an older Spore), listeners dial the broadcaster. */
const INVITE_PREFIX = 'lp2p:';

export const isLibp2pInvite = (code: string): boolean => code.trim().startsWith(INVITE_PREFIX);

export function encodeLibp2pInvite(peer: string, hint: string, ticket: string, stream: string | null): string {
  return INVITE_PREFIX + btoa(JSON.stringify({ peer, hint, ticket, ...(stream ? { stream } : {}) }));
}

export function decodeLibp2pInvite(code: string): { peer: string; hint?: string; ticket: string; stream?: string } {
  const parsed = JSON.parse(atob(code.trim().slice(INVITE_PREFIX.length))) as {
    peer?: unknown;
    hint?: unknown;
    ticket?: unknown;
    stream?: unknown;
  };
  if (
    typeof parsed.peer !== 'string' ||
    typeof parsed.ticket !== 'string' ||
    (parsed.hint !== undefined && typeof parsed.hint !== 'string') ||
    (parsed.stream !== undefined && typeof parsed.stream !== 'string')
  ) {
    throw new Error('That libp2p invite code is malformed or from an older Spore');
  }
  return { peer: parsed.peer, hint: parsed.hint as string | undefined, ticket: parsed.ticket, stream: parsed.stream as string | undefined };
}
