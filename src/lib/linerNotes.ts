// Pure helpers for Live Liner Notes (session history + safe plain-text URL segmentation).
// No React or Tauri imports, and no TS parameter properties or enums so Node can import it directly.

export interface SessionHistoryEntry {
  id: string;
  now_playing: string;
  folder?: string;
  track_notes?: string;
  playlist_notes?: string;
  seenAt: number;
}

export const MAX_SESSION_HISTORY = 20;

export function hasAnyNotes(meta: { track_notes?: string; playlist_notes?: string } | null | undefined): boolean {
  return Boolean(meta?.track_notes || meta?.playlist_notes);
}

export function pushSessionHistory(
  history: SessionHistoryEntry[],
  meta: { now_playing?: string; folder?: string; track_notes?: string; playlist_notes?: string },
  now = Date.now()
): SessionHistoryEntry[] {
  const nowPlaying = (meta.now_playing ?? '').trim();
  if (!nowPlaying) return history;

  const entryFields: Pick<SessionHistoryEntry, 'folder' | 'track_notes' | 'playlist_notes'> = {};
  if (meta.folder) entryFields.folder = meta.folder;
  if (meta.track_notes) entryFields.track_notes = meta.track_notes;
  if (meta.playlist_notes) entryFields.playlist_notes = meta.playlist_notes;

  const head = history[0];
  if (head && head.now_playing === nowPlaying) {
    const unchanged =
      head.folder === entryFields.folder &&
      head.track_notes === entryFields.track_notes &&
      head.playlist_notes === entryFields.playlist_notes;
    if (unchanged) return history;
    const updated: SessionHistoryEntry = {
      id: head.id,
      now_playing: nowPlaying,
      seenAt: head.seenAt,
      ...entryFields,
    };
    return [updated, ...history.slice(1)];
  }

  const next: SessionHistoryEntry = {
    id: `${now}-${nowPlaying}`,
    now_playing: nowPlaying,
    seenAt: now,
    ...entryFields,
  };
  return [next, ...history].slice(0, MAX_SESSION_HISTORY);
}

export type TextSegment =
  | { type: 'text'; value: string }
  | { type: 'link'; href: string; label: string };

const URL_RE = /https?:\/\/[^\s<>]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?\)\]]+$/;

export function splitTextLinks(text: string): TextSegment[] {
  if (!text) return [];
  const segments: TextSegment[] = [];
  let cursor = 0;
  URL_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(text)) !== null) {
    const start = match.index;
    if (start > cursor) {
      segments.push({ type: 'text', value: text.slice(cursor, start) });
    }
    const rawUrl = match[0];
    const trimmedPunct = rawUrl.match(TRAILING_PUNCT_RE)?.[0] ?? '';
    const href = trimmedPunct ? rawUrl.slice(0, -trimmedPunct.length) : rawUrl;
    if (href === 'http://' || href === 'https://') {
      segments.push({ type: 'text', value: rawUrl });
      cursor = start + rawUrl.length;
    } else {
      segments.push({ type: 'link', href, label: href });
      cursor = start + href.length;
    }
  }

  if (cursor < text.length) {
    segments.push({ type: 'text', value: text.slice(cursor) });
  }
  return segments;
}
