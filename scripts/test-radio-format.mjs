// Self-check for radio/2 messages and invites: node scripts/test-radio-format.mjs
import assert from 'node:assert/strict';
import { decodeLibp2pInvite, encodeAudio, encodeLibp2pInvite, encodeMeta, META_NOTES_MAX, parseRadioMessage } from '../src/lib/libp2pRadio.ts';

const opus = new Uint8Array([0xfc, 1, 2, 3]);
assert.deepEqual(parseRadioMessage(encodeAudio(opus)), { audio: opus });

const meta = { station_name: 'Spore FM', genre: 'IDM', dj_name: 'dj', now_playing: 'Artist – Tïtle' };
assert.deepEqual(parseRadioMessage(encodeMeta(meta)), { meta });
assert.equal(parseRadioMessage(encodeMeta({ ...meta, now_playing: 'x'.repeat(1000) })).meta.now_playing.length, 256);
assert.deepEqual(parseRadioMessage(encodeMeta({ ...meta, on_mic: true })), { meta: { ...meta, on_mic: true } });
assert.deepEqual(parseRadioMessage(encodeMeta({ ...meta, on_mic: false })), { meta });
assert.equal('on_mic' in parseRadioMessage(encodeMeta({ ...meta, on_mic: false })).meta, false);
{
  const raw = new TextEncoder().encode(JSON.stringify({ ...meta, on_mic: 'yes' }));
  const msg = new Uint8Array(1 + raw.length);
  msg[0] = 0x80;
  msg.set(raw, 1);
  assert.deepEqual(parseRadioMessage(msg), { meta });
}
{
  const rich = {
    ...meta,
    folder: 'musicmap/JUMP BLUES',
    track_notes: 'Recorded in 1954.',
    playlist_notes: 'Jump Blues compilation notes.',
  };
  assert.deepEqual(parseRadioMessage(encodeMeta(rich)), { meta: rich });
  const oversized = encodeMeta({
    ...meta,
    track_notes: 'a'.repeat(META_NOTES_MAX + 500),
    playlist_notes: 'b'.repeat(META_NOTES_MAX + 500),
  });
  const parsedOversized = parseRadioMessage(oversized).meta;
  assert.equal(parsedOversized.track_notes.length, META_NOTES_MAX);
  assert.equal(parsedOversized.playlist_notes.length, META_NOTES_MAX);

  const emptyOpts = parseRadioMessage(encodeMeta({ ...meta, folder: '', track_notes: '', playlist_notes: '' })).meta;
  assert.equal('folder' in emptyOpts, false);
  assert.equal('track_notes' in emptyOpts, false);
  assert.equal('playlist_notes' in emptyOpts, false);

  const badRaw = new TextEncoder().encode(JSON.stringify({ ...meta, folder: 123, track_notes: true, playlist_notes: {} }));
  const badMsg = new Uint8Array(1 + badRaw.length);
  badMsg[0] = 0x80;
  badMsg.set(badRaw, 1);
  assert.deepEqual(parseRadioMessage(badMsg), { meta });
}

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
