import { FC, useEffect, useState } from 'react';
import { BookOpen, Check, ChevronDown, ChevronUp, Copy, FolderOpen, History } from 'lucide-react';
import { hasAnyNotes, splitTextLinks, type SessionHistoryEntry } from '../lib/linerNotes';

interface LinerNotesCardProps {
  trackNotes?: string;
  playlistNotes?: string;
  folder?: string;
  history: SessionHistoryEntry[];
}

const formatClock = (ts: number): string => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const isLongNote = (text: string): boolean => text.length > 260 || text.split('\n').length > 4;

const SafeNoteText: FC<{ text: string; className?: string }> = ({ text, className = '' }) => (
  <div className={`whitespace-pre-wrap break-words text-xs text-neutral-300 leading-relaxed font-sans ${className}`}>
    {splitTextLinks(text).map((seg, i) =>
      seg.type === 'link' ? (
        <a
          key={i}
          href={seg.href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-cyan-400 hover:text-cyan-300 underline decoration-cyan-500/50 break-all"
        >
          {seg.label}
        </a>
      ) : (
        <span key={i}>{seg.value}</span>
      )
    )}
  </div>
);

/** Shared listener card (zero Tauri imports — used by both ListenView and web ListenerApp). */
export const LinerNotesCard: FC<LinerNotesCardProps> = ({ trackNotes, playlistNotes, folder, history }) => {
  const [activeTab, setActiveTab] = useState<'track' | 'playlist'>(trackNotes ? 'track' : 'playlist');
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [openHistoryId, setOpenHistoryId] = useState<string | null>(null);

  useEffect(() => {
    if (trackNotes && !playlistNotes) setActiveTab('track');
    else if (!trackNotes && playlistNotes) setActiveTab('playlist');
  }, [trackNotes, playlistNotes]);

  useEffect(() => {
    setExpanded(false);
  }, [trackNotes, playlistNotes, activeTab]);

  if (!trackNotes && !playlistNotes && history.length === 0) return null;

  const hasCurrentNotes = Boolean(trackNotes || playlistNotes);
  const currentTab: 'track' | 'playlist' =
    activeTab === 'track' && trackNotes
      ? 'track'
      : activeTab === 'playlist' && playlistNotes
        ? 'playlist'
        : trackNotes
          ? 'track'
          : 'playlist';
  const activeText = currentTab === 'track' ? trackNotes ?? '' : playlistNotes ?? '';
  const canCollapse = isLongNote(activeText);
  const shouldShowHistory = history.length > 1 || (history.length > 0 && !hasCurrentNotes);

  const handleCopy = () => {
    if (!activeText) return;
    navigator.clipboard?.writeText(activeText).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      () => {}
    );
  };

  return (
    <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-5 shadow-sm space-y-4">
      {hasCurrentNotes && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <BookOpen className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <span className="text-xs font-mono text-neutral-400 uppercase font-semibold">Liner Notes</span>
              {folder && (
                <span
                  title={folder}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-neutral-950 border border-neutral-800 text-[10px] font-mono text-neutral-400 truncate max-w-[200px]"
                >
                  <FolderOpen className="w-3 h-3 text-amber-400 shrink-0" />
                  <span className="truncate">{folder}</span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 font-mono text-[10px]">
              {trackNotes && playlistNotes && (
                <div className="flex items-center bg-neutral-950 border border-neutral-800 rounded-md p-0.5">
                  <button
                    type="button"
                    onClick={() => setActiveTab('track')}
                    className={`px-2 py-0.5 rounded cursor-pointer transition-colors ${
                      currentTab === 'track' ? 'bg-cyan-500/20 text-cyan-300 font-semibold' : 'text-neutral-400 hover:text-neutral-200'
                    }`}
                  >
                    Track
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('playlist')}
                    className={`px-2 py-0.5 rounded cursor-pointer transition-colors ${
                      currentTab === 'playlist' ? 'bg-cyan-500/20 text-cyan-300 font-semibold' : 'text-neutral-400 hover:text-neutral-200'
                    }`}
                  >
                    Album / Playlist
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={handleCopy}
                title="Copy liner notes"
                className="px-2 py-1 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 border border-neutral-700 inline-flex items-center gap-1 cursor-pointer"
              >
                {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          <SafeNoteText text={activeText} className={canCollapse && !expanded ? 'line-clamp-4' : ''} />

          {canCollapse && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="text-[11px] font-mono text-cyan-400 hover:text-cyan-300 inline-flex items-center gap-1 cursor-pointer"
            >
              {expanded ? (
                <>
                  <ChevronUp className="w-3.5 h-3.5" />
                  Show less
                </>
              ) : (
                <>
                  <ChevronDown className="w-3.5 h-3.5" />
                  Show more
                </>
              )}
            </button>
          )}
        </div>
      )}

      {shouldShowHistory && (
        <div className={hasCurrentNotes ? 'pt-3 border-t border-neutral-800/80' : ''}>
          <button
            type="button"
            onClick={() => setShowHistory((v) => !v)}
            className="w-full flex items-center justify-between text-xs font-mono text-neutral-400 hover:text-neutral-200 cursor-pointer"
          >
            <span className="inline-flex items-center gap-2 font-semibold">
              <History className="w-3.5 h-3.5 text-neutral-500" />
              Session Tracklist & Notes ({history.length})
            </span>
            {showHistory ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          {showHistory && (
            <div className="mt-3 space-y-2 max-h-64 overflow-y-auto pr-1">
              {history.map((entry) => {
                const entryHasNotes = hasAnyNotes(entry);
                const isOpen = openHistoryId === entry.id;
                return (
                  <div key={entry.id} className="bg-neutral-950/70 border border-neutral-800/80 rounded-lg p-2.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono text-[10px] text-neutral-500 shrink-0">{formatClock(entry.seenAt)}</span>
                        <span className="text-neutral-200 font-medium truncate">{entry.now_playing}</span>
                        {entry.folder && (
                          <span className="hidden sm:inline-block px-1.5 py-0.5 rounded bg-neutral-900 border border-neutral-800 text-[10px] font-mono text-neutral-500 truncate max-w-[140px]">
                            {entry.folder}
                          </span>
                        )}
                      </div>
                      {entryHasNotes && (
                        <button
                          type="button"
                          onClick={() => setOpenHistoryId(isOpen ? null : entry.id)}
                          className="text-[10px] font-mono text-cyan-400 hover:text-cyan-300 inline-flex items-center gap-1 shrink-0 cursor-pointer"
                        >
                          {isOpen ? 'Hide notes' : 'Read notes'}
                          {isOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                        </button>
                      )}
                    </div>
                    {isOpen && entryHasNotes && (
                      <div className="mt-2 pt-2 border-t border-neutral-800/70 space-y-2">
                        {entry.track_notes && (
                          <div>
                            <div className="text-[10px] font-mono uppercase text-neutral-500 mb-1">Track</div>
                            <SafeNoteText text={entry.track_notes} />
                          </div>
                        )}
                        {entry.playlist_notes && (
                          <div>
                            <div className="text-[10px] font-mono uppercase text-neutral-500 mb-1">Album / Playlist</div>
                            <SafeNoteText text={entry.playlist_notes} />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
