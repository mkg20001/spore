// How a libp2p radio listener tunes in, as one transition function: the relayed stream first,
// the broadcaster directly when the relay can't carry it (failed, broke, or ended), and the end.
// No Tauri imports, enums or parameter properties, so Node can import it directly (see
// scripts/test-radio-tuner.mjs); listenRadio in libp2p.ts runs the effects.

export type TunerState =
  | { kind: 'connecting' }
  /** Audio from the relay; `presence` tells the broadcaster we're listening. */
  | { kind: 'relayed' }
  /** Audio from the broadcaster itself. */
  | { kind: 'direct' }
  | { kind: 'ended'; why: string }
  | { kind: 'stopped' };

export type TunerEvent =
  | { type: 'relay_up' }
  /** Subscribing failed (unknown stream, no relay reachable). */
  | { type: 'relay_failed'; why: string }
  /** The subscription ended: `END` from the relay, or a close, with or without an error. */
  | { type: 'relay_lost'; why: string }
  /** The broadcaster says its stream moved to another relay: the new ticket. */
  | { type: 'moved'; ticket: string }
  | { type: 'direct_up' }
  | { type: 'direct_failed'; why: string }
  /** The broadcaster's channel ended: the broadcast is over (or the broadcaster went away). */
  | { type: 'direct_lost'; why: string }
  | { type: 'stopped' };

export type TunerEffect =
  | { type: 'subscribe'; ticket: string }
  | { type: 'open_direct' }
  /** Open the presence channel (relayed listeners only), retrying until it's up. */
  | { type: 'presence' }
  | { type: 'drop_relay' }
  | { type: 'teardown' };

export interface Step {
  state: TunerState;
  effects: TunerEffect[];
}

/** Where tuning in starts: the relayed stream if the invite names one, else the broadcaster. */
export function start(streamTicket: string | undefined): Step {
  return {
    state: { kind: 'connecting' },
    effects: streamTicket ? [{ type: 'subscribe', ticket: streamTicket }] : [{ type: 'open_direct' }],
  };
}

/**
 * The next state and what to do, for every state and event: an event that doesn't apply (late,
 * from a channel already replaced) changes nothing. The relayed stream ending any way, even
 * cleanly, falls back to the broadcaster: if the broadcast is over, that fails and ends it.
 */
export function step(state: TunerState, event: TunerEvent): Step {
  const stay: Step = { state, effects: [] };
  if (state.kind === 'stopped' || state.kind === 'ended') return stay;
  if (event.type === 'stopped') return { state: { kind: 'stopped' }, effects: [{ type: 'teardown' }] };
  switch (state.kind) {
    case 'connecting':
      switch (event.type) {
        case 'relay_up':
          return { state: { kind: 'relayed' }, effects: [{ type: 'presence' }] };
        case 'relay_failed':
        case 'relay_lost':
          return { state, effects: [{ type: 'drop_relay' }, { type: 'open_direct' }] };
        case 'direct_up':
          return { state: { kind: 'direct' }, effects: [] };
        case 'direct_failed':
        case 'direct_lost':
          return { state: { kind: 'ended', why: event.why }, effects: [{ type: 'teardown' }] };
        default:
          return stay;
      }
    case 'relayed':
      switch (event.type) {
        case 'relay_lost':
          return { state: { kind: 'connecting' }, effects: [{ type: 'drop_relay' }, { type: 'open_direct' }] };
        case 'moved':
          return { state, effects: [{ type: 'subscribe', ticket: event.ticket }] };
        default:
          return stay;
      }
    case 'direct':
      switch (event.type) {
        case 'direct_lost':
          return { state: { kind: 'ended', why: event.why }, effects: [{ type: 'teardown' }] };
        default:
          return stay;
      }
  }
}

/** The session's connection state for a tuner state (`stalled`: a live channel says it's behind). */
export function connectionState(state: TunerState, stalled: boolean): RTCPeerConnectionState {
  switch (state.kind) {
    case 'connecting':
      return 'connecting';
    case 'relayed':
    case 'direct':
      return stalled ? 'disconnected' : 'connected';
    case 'ended':
      return 'disconnected';
    case 'stopped':
      return 'closed';
  }
}
