// Types for the part of @libp2p-rtc/web the listener uses. The SDK is imported from its published
// URL (see sdk.ts); its full typings are at https://free-network.github.io/libp2p-rtc/sdk/.
declare module 'https://free-network.github.io/libp2p-rtc/web/dist/index.js' {
  export class RtcError extends Error {
    readonly code: string;
  }

  /** Channel events: `message` (detail: Uint8Array), `gap` (detail: messages the peer dropped:
   * the broadcaster sends live), `eof`, `stalled`, `resumed`, `closed`. */
  export class RtcChannel extends EventTarget {
    readonly peer: string;
    closed: boolean;
    write(data: Uint8Array | string): Promise<void>;
    reset(): void;
  }

  /** Events: `message` (detail: Uint8Array), `gap` (detail: frames lost), `eof`, `closed`
   * (detail: `{code, message}` or null). */
  export class RtcSubscription extends EventTarget {
    closed: boolean;
    close(): void;
  }

  export class RtcNode extends EventTarget {
    peerId: string;
    static start(options?: { storage?: string | false }): Promise<RtcNode>;
    open(peer: string, protocol: string, options?: { hint?: string }): Promise<RtcChannel>;
    subscribe(ticket: string): Promise<RtcSubscription>;
    close(): void;
  }
}
