// Self-check for Live Liner Notes helpers: node scripts/test-liner-notes.mjs
import assert from 'node:assert/strict';
import {
  MAX_SESSION_HISTORY,
  hasAnyNotes,
  pushSessionHistory,
  splitTextLinks,
} from '../src/lib/linerNotes.ts';

// 1. hasAnyNotes
assert.equal(hasAnyNotes(null), false);
assert.equal(hasAnyNotes({}), false);
assert.equal(hasAnyNotes({ track_notes: 'hello' }), true);
assert.equal(hasAnyNotes({ playlist_notes: 'album info' }), true);

// 2. pushSessionHistory: ignore empty now_playing
assert.deepEqual(pushSessionHistory([], { now_playing: '   ' }, 100), []);

// 3. pushSessionHistory: prepend new track & update top entry in place without duplicates
let hist = pushSessionHistory([], { now_playing: 'Artist - One', folder: 'JUMP BLUES' }, 1000);
assert.equal(hist.length, 1);
assert.equal(hist[0].seenAt, 1000);

hist = pushSessionHistory(
  hist,
  { now_playing: 'Artist - One', folder: 'JUMP BLUES', track_notes: 'Note arrived' },
  1200
);
assert.equal(hist.length, 1);
assert.equal(hist[0].seenAt, 1000);
assert.equal(hist[0].track_notes, 'Note arrived');

// Toggling notes off replaces top entry fields cleanly
hist = pushSessionHistory(hist, { now_playing: 'Artist - One', folder: 'JUMP BLUES' }, 1300);
assert.equal(hist.length, 1);
assert.equal('track_notes' in hist[0], false);

// Identical update returns same array reference
const sameRef = pushSessionHistory(hist, { now_playing: 'Artist - One', folder: 'JUMP BLUES' }, 1400);
assert.equal(sameRef, hist);

// New track prepends
hist = pushSessionHistory(hist, { now_playing: 'Artist - Two', playlist_notes: 'Episode 1' }, 2000);
assert.equal(hist.length, 2);
assert.equal(hist[0].now_playing, 'Artist - Two');
assert.equal(hist[1].now_playing, 'Artist - One');

// Cap at MAX_SESSION_HISTORY
let capped = [];
for (let i = 1; i <= MAX_SESSION_HISTORY + 5; i++) {
  capped = pushSessionHistory(capped, { now_playing: `Track ${i}` }, i * 1000);
}
assert.equal(capped.length, MAX_SESSION_HISTORY);
assert.equal(capped[0].now_playing, `Track ${MAX_SESSION_HISTORY + 5}`);
assert.equal(capped[MAX_SESSION_HISTORY - 1].now_playing, 'Track 6');

// 4. splitTextLinks
assert.deepEqual(splitTextLinks(''), []);
assert.deepEqual(splitTextLinks('Plain liner note'), [{ type: 'text', value: 'Plain liner note' }]);
assert.deepEqual(
  splitTextLinks('See https://example.com/info. And (http://archive.org/item), thanks!'),
  [
    { type: 'text', value: 'See ' },
    { type: 'link', href: 'https://example.com/info', label: 'https://example.com/info' },
    { type: 'text', value: '. And (' },
    { type: 'link', href: 'http://archive.org/item', label: 'http://archive.org/item' },
    { type: 'text', value: '), thanks!' },
  ]
);
// javascript: pseudo-URLs must stay plain text
assert.deepEqual(splitTextLinks('Do not click javascript:alert(1)'), [
  { type: 'text', value: 'Do not click javascript:alert(1)' },
]);

console.log('liner notes: ok');
