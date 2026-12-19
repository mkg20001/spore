// Self-check for the radio listener's tuner: node scripts/test-radio-tuner.mjs
import assert from 'node:assert/strict';
import { connectionState, start, step } from '../src/lib/radioTuner.ts';

const run = (events, streamTicket = 'rts1.a') => {
  let { state, effects } = start(streamTicket);
  const all = [...effects];
  for (const event of events) {
    ({ state, effects } = step(state, event));
    all.push(...effects);
  }
  return { state, effects: all.map((e) => e.type) };
};

// An invite with a relayed stream subscribes; without one, it dials the broadcaster.
assert.deepEqual(start('rts1.a').effects, [{ type: 'subscribe', ticket: 'rts1.a' }]);
assert.deepEqual(start(undefined).effects, [{ type: 'open_direct' }]);

// Relayed, with presence.
let r = run([{ type: 'relay_up' }]);
assert.equal(r.state.kind, 'relayed');
assert.deepEqual(r.effects, ['subscribe', 'presence']);

// The bug this replaces: the relayed stream ending cleanly (relay reaped or cut it) went silent.
// Now any end of it falls back to the broadcaster.
r = run([{ type: 'relay_up' }, { type: 'relay_lost', why: 'eof' }]);
assert.equal(r.state.kind, 'connecting');
assert.deepEqual(r.effects.slice(-2), ['drop_relay', 'open_direct']);
r = run([{ type: 'relay_up' }, { type: 'relay_lost', why: 'eof' }, { type: 'direct_up' }]);
assert.equal(r.state.kind, 'direct');

// If the broadcast really is over, the broadcaster refuses us too: ended, torn down.
r = run([{ type: 'relay_up' }, { type: 'relay_lost', why: 'eof' }, { type: 'direct_failed', why: 'reset' }]);
assert.deepEqual(r.state, { kind: 'ended', why: 'reset' });
assert.equal(r.effects.at(-1), 'teardown');

// Subscribing fails: straight to the broadcaster.
r = run([{ type: 'relay_failed', why: 'unknown' }, { type: 'direct_up' }]);
assert.equal(r.state.kind, 'direct');
assert.deepEqual(r.effects, ['subscribe', 'drop_relay', 'open_direct']);

// Following the stream to a new relay; a failed follow keeps the old subscription.
r = run([{ type: 'relay_up' }, { type: 'moved', ticket: 'rts1.b' }, { type: 'relay_failed', why: 'x' }]);
assert.equal(r.state.kind, 'relayed');
assert.deepEqual(r.effects, ['subscribe', 'presence', 'subscribe']);

// Direct listening ends when the broadcaster's channel does.
r = run([{ type: 'direct_up' }, { type: 'direct_lost', why: 'eof' }], undefined);
assert.equal(r.state.kind, 'ended');

// Stopping ends everything once; later events change nothing.
r = run([{ type: 'relay_up' }, { type: 'stopped' }, { type: 'relay_lost', why: 'reset' }, { type: 'direct_up' }]);
assert.equal(r.state.kind, 'stopped');
assert.deepEqual(r.effects, ['subscribe', 'presence', 'teardown']);

// Late events that don't apply are ignored (e.g. a relay coming up while direct).
r = run([{ type: 'relay_failed', why: 'x' }, { type: 'direct_up' }, { type: 'relay_up' }]);
assert.equal(r.state.kind, 'direct');

assert.equal(connectionState({ kind: 'connecting' }, false), 'connecting');
assert.equal(connectionState({ kind: 'relayed' }, false), 'connected');
assert.equal(connectionState({ kind: 'direct' }, true), 'disconnected');
assert.equal(connectionState({ kind: 'ended', why: '' }, false), 'disconnected');
assert.equal(connectionState({ kind: 'stopped' }, false), 'closed');

console.log('radio tuner: ok');
