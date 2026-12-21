// A client for rtc-node's WebSocket protocol, version 3 (libp2p-rtc's PROTOCOL.md), ported from
// libp2p-rtc/examples/call/rtc-node.js. The session uses one identity: the node's own (with or
// without Tor), or an onion-only one made for it (a new peer id each time).
//
//   const node = await RtcNode.connect('ws://127.0.0.1:7700/v3', { token, tor: true });
//   await node.register('/chat/1', (channel) => channel.addEventListener('message', ...));
//   const channel = await node.open(peerId, '/chat/1', { hint });
//   await channel.write(bytes);

const encoder = new TextEncoder();

export class RtcError extends Error {
  readonly code: string;
  constructor({ code, message }: { code: string; message: string }) {
    super(message);
    this.code = code;
  }
}

export interface ChannelError {
  code: string;
  message: string;
}

type Pending = { resolve: (value: any) => void; reject: (err: Error) => void; map?: (ok: any) => unknown };

export interface Identity {
  /** The node's own identity: Tor as the last resort, and its onion address in the hint. */
  tor?: boolean;
  /** Instead, an identity of this session's that only uses Tor: peers never learn our IP. */
  onionOnly?: boolean;
  /** The node's `--token` (Spore's built-in node), or a token an earlier approval gave us. */
  token?: string;
  /** Without a (valid) token, the node asks its user: show them `ui`, the node's approval page.
   * `connect` resolves once they allowed us. Unset, a challenge is an error. */
  onPermission?: (ui: string) => void;
}

type Hello = Record<'regular' | 'onion', { peerId: string; hint: string } | null> & {
  limits?: { window: number; recvCredit?: boolean };
};

/** How a channel's messages travel (PROTOCOL.md, "Model"): `messages` (default) waits for the
 * peer; `live` never waits, the node dropping our oldest unsent messages while the peer is
 * behind (it gets a `gap` event); `raw` is the stream's bytes as they are. */
export type Framing = 'messages' | 'live' | 'raw';

export class RtcNode extends EventTarget {
  private ws!: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly channels = new Map<number, RtcChannel>();
  private readonly handlers = new Map<string, (channel: RtcChannel) => void>();
  peerId = '';
  hint = '';
  closed = false;
  /** A token the node gave us (after approval): keep it for the next `connect`. */
  token: string | null = null;
  /** Whether the token we connected with was refused (unknown, revoked): forget it. */
  tokenRejected = false;
  /** Frames per channel the node sends ahead of what we've read; 0 with a node from before
   * receive credit, which sends all a peer has. */
  private window = 0;
  private granted: { resolve: (msg: any) => void; reject: (err: Error) => void } | null = null;

  /** Connects and says hello, authorized by `identity.token`. */
  static async connect(url: string, identity: Identity = {}): Promise<RtcNode> {
    const node = new RtcNode();
    await node.open_(url, identity);
    return node;
  }

  private open_(url: string, { tor = true, onionOnly = false, token, onPermission }: Identity): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, 'libp2p-rtc.v3');
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      let opened = false;
      ws.onopen = async () => {
        opened = true;
        try {
          const asked = onionOnly ? { regular: false, onionOnly: true } : { regular: { tor } };
          let hello = await this.request<Hello & { challenge?: { ui: string }; rejected?: string; token?: string }>('hello', {
            version: 3,
            ...asked,
            app: 'Spore',
            // The node sends a channel's messages only as we return credit for them: without, a
            // peer's file arrives as fast as the network has it and waits in the page's memory.
            recvCredit: true,
            // What Spore asks a local node's user for (its built-in node's token allows everything).
            scopes: { protocols: ['/spore/'], status: true },
            auth: token ? { token } : null,
          });
          if (hello.challenge) {
            this.tokenRejected = !!hello.rejected;
            if (!onPermission) throw new Error(`rtc-node didn't accept Spore's token${hello.rejected ? ` (${hello.rejected})` : ''}`);
            const granted = new Promise<any>((ok, fail) => (this.granted = { resolve: ok, reject: fail }));
            onPermission(hello.challenge.ui);
            const answer = await granted;
            this.token = answer.token;
            hello = answer.hello;
          } else if (hello.token) {
            this.token = hello.token;
          }
          const ours = onionOnly ? hello.onion : hello.regular;
          if (!ours) throw new Error('rtc-node gave this session no identity');
          this.peerId = ours.peerId;
          this.hint = ours.hint;
          this.window = hello.limits?.recvCredit ? hello.limits.window : 0;
          resolve();
        } catch (e) {
          reject(e as Error);
        }
      };
      ws.onclose = (e) => {
        this.closed = true;
        if (!opened) reject(new Error("can't reach rtc-node"));
        const gone = new RtcError({ code: 'shutdown', message: e.reason || 'connection to rtc-node closed' });
        for (const { reject: fail } of this.pending.values()) fail(gone);
        this.pending.clear();
        for (const channel of this.channels.values()) channel._closed({ code: 'shutdown', message: gone.message });
        this.channels.clear();
        this.dispatchEvent(new CustomEvent('close', { detail: { code: e.code, reason: e.reason } }));
      };
      // A refused handshake (wrong token, origin not allowed) may fire only `error`.
      ws.onerror = () => opened || reject(new Error("can't reach rtc-node"));
      ws.onmessage = (e) => this.onMessage(e.data);
    });
  }

  close(): void {
    this.ws.close();
  }

  /** `map` runs on the reply as it arrives, before any later message is handled. */
  request<T = Record<string, never>>(
    op: string,
    params: Record<string, unknown> = {},
    map?: (ok: any) => T
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, map });
      this.ws.send(JSON.stringify({ id, op, ...params }));
    });
  }

  /** Accepts channels peers open on `protocol`; `onChannel` gets each one. `framing` is how we
   * send on them. */
  async register(protocol: string, onChannel: (channel: RtcChannel) => void, { framing }: { framing?: Framing } = {}): Promise<void> {
    await this.request('register', { protocol, framing });
    this.handlers.set(protocol, onChannel);
  }

  /** Opens a channel to `peer` (connecting first; `hint` speeds that up). */
  async open(peer: string, protocol: string, { hint, framing }: { hint?: string; framing?: Framing } = {}): Promise<RtcChannel> {
    // Registered on the reply itself: its credit event can follow before an `await` resumes.
    return this.request('open', { peer, protocol, hint, framing }, ({ ch }: { ch: number }) => this.channel(ch, peer, protocol));
  }

  /** Publishes a live stream through a relay, which copies it to every subscriber: the channel
   * is send-only, `ticket` (`rts1.…`) is what subscribers need. The channel's `ticket` event
   * (detail: the new ticket) says when it moved relays. `relays`: how many we upload to (1 to 4;
   * subscribers switch between them by themselves); `mirrors`: how many more relays copy it from
   * those, for more listeners than one relay takes (64). */
  publish({ relays, mirrors }: { relays?: number; mirrors?: number } = {}): Promise<{ channel: RtcChannel; ticket: string }> {
    return this.request('publish', { relays, mirrors }, ({ ch, ticket }: { ch: number; ticket: string }) => ({
      channel: this.channel(ch, this.peerId, 'replicate'),
      ticket,
    }));
  }

  /** Listens to a published stream: a receive-only channel, with `gap` events (detail: frames
   * lost) and `header` events (detail: the publisher's header, if it set one) besides `message`,
   * `eof` and `closed`. */
  subscribe(ticket: string): Promise<RtcChannel> {
    return this.request('subscribe', { ticket }, ({ ch }: { ch: number }) => this.channel(ch, '', 'replicate'));
  }

  status<T>(): Promise<T> {
    return this.request<T>('status');
  }

  /** The node's connection graph, as an SVG document. */
  async graph(): Promise<string> {
    return (await this.request<{ svg: string }>('graph')).svg;
  }

  private channel(id: number, peer: string, protocol: string): RtcChannel {
    // Published and subscribed streams have no receive credit: their relay drops what's late.
    const window = protocol === 'replicate' ? 0 : this.window;
    const channel = new RtcChannel(this.ws, (op, params) => this.request(op, params), id, peer, protocol, window);
    this.channels.set(id, channel);
    return channel;
  }

  private onMessage(data: ArrayBuffer | string) {
    if (data instanceof ArrayBuffer) {
      const id = new DataView(data).getUint32(0);
      this.channels.get(id)?._message(new Uint8Array(data, 4));
      return;
    }
    const msg = JSON.parse(data);
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject, map } = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      return msg.err ? reject(new RtcError(msg.err)) : resolve(map ? map(msg.ok) : msg.ok);
    }
    const channel = this.channels.get(msg.ch);
    switch (msg.ev) {
      case 'auth':
        if (msg.granted) this.granted?.resolve(msg);
        else this.granted?.reject(new RtcError({ code: 'denied', message: 'Spore was not allowed on this rtc-node' }));
        this.granted = null;
        break;
      case 'incoming': {
        const created = this.channel(msg.ch, msg.peer, msg.protocol);
        const handler = this.handlers.get(msg.protocol);
        if (handler) handler(created);
        else created.reset();
        break;
      }
      case 'credit':
        channel?._credit(msg.messages);
        break;
      case 'eof':
      case 'stalled':
      case 'resumed':
        channel?.dispatchEvent(new Event(msg.ev));
        break;
      case 'closed':
        this.channels.delete(msg.ch);
        channel?._closed(msg.error);
        break;
      case 'ticket':
        channel?.dispatchEvent(new CustomEvent('ticket', { detail: msg.ticket }));
        break;
      case 'subscribed':
      case 'unsubscribed':
        channel?.dispatchEvent(new CustomEvent(msg.ev, { detail: msg.peer }));
        break;
      case 'gap':
        channel?.dispatchEvent(new CustomEvent('gap', { detail: msg.lost }));
        break;
      case 'header':
        // The next binary frame on the channel is the header.
        channel?._headerNext();
        break;
      case 'hint':
        // Only the regular identity's hint changes; an onion-only one's address is fixed.
        if (msg.as !== 'regular') break;
        this.hint = msg.hint;
        this.dispatchEvent(new CustomEvent('hint', { detail: msg.hint }));
        break;
      case 'node':
        this.dispatchEvent(new CustomEvent('node', { detail: msg.event }));
        break;
    }
  }
}

/**
 * One channel. Events: `message` (detail: Uint8Array), `gap` (detail: messages the peer dropped,
 * on its `live` channels and relayed streams), `eof`, `stalled`, `resumed`, `credit`, `closed`
 * (detail: null or {code, message}; `peer_restarting` and `peer_shutdown` say the peer's node
 * stopped). A published stream's also: `ticket` (detail: the new ticket), `subscribed` and
 * `unsubscribed` (detail: the subscriber's PeerId); a subscription's `header`.
 *
 * The node sends `window` messages ahead of the ones we're done with, and the peer waits for the
 * rest. A message is done when its `message` listeners return, or later if one calls `hold`.
 */
export class RtcChannel extends EventTarget {
  private queue: { bytes: Uint8Array; sent: () => void; failed: (err: Error) => void }[] = [];
  private header = false;
  /** Work the listeners of the message being dispatched asked us to wait for. */
  private held: Promise<unknown>[] | null = null;
  /** Messages done with, whose receive credit the node doesn't have back yet. */
  private owed = 0;
  credit = 0;
  closed = false;

  constructor(
    private readonly ws: WebSocket,
    private readonly request: (op: string, params: Record<string, unknown>) => Promise<unknown>,
    readonly id: number,
    readonly peer: string,
    readonly protocol: string,
    private readonly window = 0
  ) {
    super();
  }

  /** Sends now if there's credit; `false` if not (the caller drops it: live audio). */
  send(data: Uint8Array | string): boolean {
    if (this.closed || this.credit === 0 || this.queue.length) return false;
    this.writeFrame(toBytes(data));
    return true;
  }

  /** Sends in order once credit allows; resolves when the node has taken it. */
  write(data: Uint8Array | string): Promise<void> {
    if (this.closed) return Promise.reject(new Error(`channel ${this.id} is closed`));
    if (this.send(data)) return Promise.resolve();
    return new Promise((sent, failed) => this.queue.push({ bytes: toBytes(data), sent, failed }));
  }

  /** A published stream's header (at most 65508 bytes): relays keep the latest and send it to
   * each new subscriber before any message, and to current ones when it changes. */
  setHeader(data: Uint8Array | string): Promise<void> {
    if (this.closed) return Promise.reject(new Error(`channel ${this.id} is closed`));
    let binary = '';
    for (const byte of toBytes(data)) binary += String.fromCharCode(byte);
    return this.request('set_header', { ch: this.id, header: btoa(binary) }).then(() => {});
  }

  /** Half-close once queued messages are out: we send nothing more. */
  close(): void {
    if (this.closed) return;
    // Errors mean the channel is gone already; its `closed` event says why.
    this.flushThen(() => this.request('close', { ch: this.id }).catch(() => {}));
  }

  reset(): void {
    if (this.closed) return;
    this.failQueued('reset');
    this.request('reset', { ch: this.id }).catch(() => {});
  }

  private failQueued(why: string) {
    for (const { failed } of this.queue) failed(new Error(`channel ${this.id}: ${why}`));
    this.queue = [];
  }

  private flushThen(action: () => void) {
    if (!this.queue.length) return action();
    this.addEventListener('credit', () => this.flushThen(action), { once: true });
  }

  private writeFrame(bytes: Uint8Array) {
    const frame = new Uint8Array(4 + bytes.byteLength);
    new DataView(frame.buffer).setUint32(0, this.id);
    frame.set(bytes, 4);
    this.credit--;
    this.ws.send(frame);
  }

  _credit(n: number) {
    this.credit += n;
    while (this.credit > 0 && this.queue.length) {
      const { bytes, sent } = this.queue.shift()!;
      this.writeFrame(bytes);
      sent();
    }
    this.dispatchEvent(new Event('credit'));
  }

  _headerNext() {
    this.header = true;
  }

  /** For a `message` listener, while it runs: the message isn't done until `work` settles, so
   * the peer waits for it (a chunk being written to disk). */
  hold(work: Promise<unknown>): void {
    this.held?.push(work);
  }

  _message(bytes: Uint8Array) {
    const kind = this.header ? 'header' : 'message';
    this.header = false;
    this.held = [];
    this.dispatchEvent(new CustomEvent(kind, { detail: bytes }));
    const held = this.held;
    this.held = null;
    if (held.length) void Promise.allSettled(held).then(() => this.done());
    else this.done();
  }

  /** Returns a finished message's receive credit to the node, half a window at a time. */
  private done() {
    if (!this.window || this.closed || ++this.owed < this.window / 2) return;
    this.request('credit', { ch: this.id, messages: this.owed }).catch(() => {});
    this.owed = 0;
  }

  _closed(error: ChannelError | null) {
    if (this.closed) return;
    this.closed = true;
    this.failQueued(error?.message ?? 'closed');
    this.dispatchEvent(new CustomEvent('closed', { detail: error || null }));
  }
}

const toBytes = (data: Uint8Array | string): Uint8Array => (typeof data === 'string' ? encoder.encode(data) : data);
