// Self-check for radio/2 messages and invites: node scripts/test-radio-format.mjs
import assert from 'node:assert/strict';
import { decodeLibp2pInvite, encodeAudio, encodeLibp2pInvite, encodeMeta, parseRadioMessage } from '../src/lib/libp2pRadio.ts';

const opus = new Uint8Array([0xfc, 1, 2, 3]);
assert.deepEqual(parseRadioMessage(encodeAudio(opus)), { audio: opus });

const meta = { station_name: 'Spore FM', genre: 'IDM', dj_name: 'dj', now_playing: 'Artist – Tïtle' };
assert.deepEqual(parseRadioMessage(encodeMeta(meta)), { meta });
assert.equal(parseRadioMessage(encodeMeta({ ...meta, now_playing: 'x'.repeat(1000) })).meta.now_playing.length, 256);

assert.equal(parseRadioMessage(new Uint8Array([0x81, 0x7b, 0x7d])), null, 'reserved bits set');
assert.equal(parseRadioMessage(new Uint8Array([0x80, 0x7b])), null, 'bad JSON');
assert.equal(parseRadioMessage(new Uint8Array()), null);

const invite = decodeLibp2pInvite(encodeLibp2pInvite('peer', 'hint', 'rts1.x'));
assert.equal(invite.stream, 'rts1.x');
assert.equal(invite.v2, true);
assert.equal(decodeLibp2pInvite(encodeLibp2pInvite('peer', 'hint', null)).v2, true, 'v2 without a relay');
const old = decodeLibp2pInvite('lp2p:' + btoa(JSON.stringify({ peer: 'p', stream: 'rts1.old' })));
assert.deepEqual([old.stream, old.v2], ['rts1.old', false]);
console.log('radio format: ok');
