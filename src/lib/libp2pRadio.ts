// libp2p radio's wire format, shared by Spore and the browser listener (listen.html): the radio
// protocol and its invite codes. No Tauri imports, so plain web pages can use it.

/** Radio: listeners open it to the broadcaster and send a ticket they made up (one per listener,
 * kept across reconnects); the broadcaster then sends one Opus packet per message. A listener on
 * the relayed stream sends `<ticket> stream` instead: then the channel only tells the broadcaster it's there, and the broadcaster sends the
 * stream's new ticket on it when the stream moves to another relay. */
export const RADIO_PROTOCOL = '/spore/radio/1';

/** Like RADIO_PROTOCOL, but every audio-carrying message (and the relayed stream's header) starts
 * with a type byte: its top bit set for station metadata (UTF-8 JSON), clear for one Opus packet.
 * The other bits are reserved: zero, and messages with any of them set are dropped. The
 * broadcaster sends direct listeners metadata after their ticket and whenever it changes; on the
 * relayed stream metadata is the stream's header, which relays send each new subscriber first. */
export const RADIO_PROTOCOL_V2 = '/spore/radio/2';

const META = 0x80;

/** What the station tells listeners about itself (the Freenet contract's StationInfo fields). */
export interface RadioMeta {
  station_name: string;
  genre: string;
  dj_name: string;
  now_playing: string;
  /** True while the DJ is speaking over the stream via talkover mic. */
  on_mic?: boolean;
  /** Relative folder name (e.g. "musicmap/JUMP BLUES") of the track on air. */
  folder?: string;
  /** Optional track liner notes (from sidecar .description/.txt/.nfo or embedded tag). */
  track_notes?: string;
  /** Optional folder/playlist liner notes. */
  playlist_notes?: string;
}

/** Longest string we send per short metadata field. */
const META_FIELD_MAX = 256;
/** Longest string we send per liner note field, staying far below the 64 KiB relay header limit. */
export const META_NOTES_MAX = 6000;

export function normalizeRadioMeta(meta: RadioMeta): RadioMeta {
  const normalized: RadioMeta = {
    station_name: String(meta.station_name ?? '').slice(0, META_FIELD_MAX),
    genre: String(meta.genre ?? '').slice(0, META_FIELD_MAX),
    dj_name: String(meta.dj_name ?? '').slice(0, META_FIELD_MAX),
    now_playing: String(meta.now_playing ?? '').slice(0, META_FIELD_MAX),
  };
  if (meta.on_mic === true) normalized.on_mic = true;
  if (typeof meta.folder === 'string' && meta.folder.length > 0) {
    normalized.folder = meta.folder.slice(0, META_FIELD_MAX);
  }
  if (typeof meta.track_notes === 'string' && meta.track_notes.length > 0) {
    normalized.track_notes = meta.track_notes.slice(0, META_NOTES_MAX);
  }
  if (typeof meta.playlist_notes === 'string' && meta.playlist_notes.length > 0) {
    normalized.playlist_notes = meta.playlist_notes.slice(0, META_NOTES_MAX);
  }
  return normalized;
}

export function parseRadioMetaJson(raw: string): RadioMeta | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    const field = (k: string, max = META_FIELD_MAX) =>
      typeof parsed[k] === 'string' ? (parsed[k] as string).slice(0, max) : '';
    const meta: RadioMeta = {
      station_name: field('station_name'),
      genre: field('genre'),
      dj_name: field('dj_name'),
      now_playing: field('now_playing'),
    };
    if (parsed.on_mic === true) meta.on_mic = true;
    const folder = field('folder');
    if (folder) meta.folder = folder;
    const trackNotes = field('track_notes', META_NOTES_MAX);
    if (trackNotes) meta.track_notes = trackNotes;
    const playlistNotes = field('playlist_notes', META_NOTES_MAX);
    if (playlistNotes) meta.playlist_notes = playlistNotes;
    return meta;
  } catch {
    return null;
  }
}

export const encodeAudio = (opus: Uint8Array): Uint8Array => {
  const message = new Uint8Array(1 + opus.length);
  message.set(opus, 1);
  return message;
};

export function encodeMeta(meta: RadioMeta): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(normalizeRadioMeta(meta)));
  const message = new Uint8Array(1 + json.length);
  message[0] = META;
  message.set(json, 1);
  return message;
}

/** A radio/2 message or header: audio, metadata, or null for one we don't understand. */
export function parseRadioMessage(message: Uint8Array): { audio: Uint8Array } | { meta: RadioMeta } | null {
  if (message.length < 1) return null;
  if (message[0] === 0) return { audio: message.subarray(1) };
  if (message[0] !== META) return null;
  const meta = parseRadioMetaJson(new TextDecoder().decode(message.subarray(1)));
  return meta ? { meta } : null;
}

/** Radio invite codes for libp2p mode: one per station, no answer code needed. `v: 2` says the
 * broadcaster speaks radio/2. `stream2`, the relayed stream's ticket (radio/2 messages), is
 * optional: without it, listeners dial the broadcaster. Older Spore reads only `stream` (bare
 * Opus), so it never sees `stream2` and tunes in directly on radio/1. `stream` and `ticket` are only in invites from an older Spore; `ticket`
 * admits just the listener it made the invite for. */
const INVITE_PREFIX = 'lp2p:';

export const isLibp2pInvite = (code: string): boolean => code.trim().startsWith(INVITE_PREFIX);

export function encodeLibp2pInvite(peer: string, hint: string, stream: string | null): string {
  return INVITE_PREFIX + btoa(JSON.stringify({ peer, hint, v: 2, ...(stream ? { stream2: stream } : {}) }));
}

/** `stream` is the relayed stream's ticket; `v2`: the broadcaster speaks radio/2, on that stream too. */
export function decodeLibp2pInvite(code: string): { peer: string; hint?: string; ticket?: string; stream?: string; v2: boolean } {
  const parsed = JSON.parse(atob(code.trim().slice(INVITE_PREFIX.length))) as {
    peer?: unknown;
    hint?: unknown;
    ticket?: unknown;
    stream?: unknown;
    stream2?: unknown;
    v?: unknown;
  };
  if (
    typeof parsed.peer !== 'string' ||
    (parsed.ticket !== undefined && typeof parsed.ticket !== 'string') ||
    (parsed.hint !== undefined && typeof parsed.hint !== 'string') ||
    (parsed.stream !== undefined && typeof parsed.stream !== 'string') ||
    (parsed.stream2 !== undefined && typeof parsed.stream2 !== 'string')
  ) {
    throw new Error('That libp2p invite code is malformed');
  }
  return {
    peer: parsed.peer,
    hint: parsed.hint as string | undefined,
    ticket: parsed.ticket as string | undefined,
    stream: (parsed.stream2 ?? parsed.stream) as string | undefined,
    v2: parsed.v === 2,
  };
}

/** A PeerId short enough for the UI: 12D3KooW…abc123. */
export const shortPeer = (peer: string): string => (peer.length > 16 ? `${peer.slice(0, 8)}…${peer.slice(-6)}` : peer);
