import { useEffect, useRef, useState, FC } from 'react';
import { Send, Radio, Headphones } from 'lucide-react';
import { lobby, lobbyMessages, liveStations, LobbyState, MAX_TEXT_LEN } from '../lib/freenetLobby';

interface ChatViewProps {
  myPeerId: string;
  /** Open a public station's `spore:radio:` link in the Radio tab. */
  onListen: (link: string) => void;
}

const NICK_COLORS = ['text-emerald-400', 'text-cyan-400', 'text-amber-400', 'text-rose-400', 'text-violet-400', 'text-lime-400'];
const nickColor = (peerId: string) =>
  NICK_COLORS[[...peerId].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % NICK_COLORS.length];

const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export const ChatView: FC<ChatViewProps> = ({ myPeerId, onListen }) => {
  const [state, setState] = useState<LobbyState>({ messages: {}, stations: {} });
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => lobby.subscribe(setState), []);

  const messages = lobbyMessages(state);
  const stations = liveStations(state);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length]);

  const send = async () => {
    const text = draft;
    if (!text.trim()) return;
    setDraft('');
    setError(null);
    try {
      await lobby.send(text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="flex-1 flex h-full bg-neutral-950 overflow-hidden font-mono text-xs">
      <div className="flex-1 flex flex-col min-w-0">
        <div className="px-3 py-2 bg-neutral-900/70 border-b border-neutral-800 flex items-center justify-between">
          <span className="text-neutral-200 font-semibold">#lobby</span>
          <span className="text-[11px] text-neutral-400">
            {lobby.status === 'online' ? 'Connected to Freenet' : lobby.status === 'connecting' ? 'Connecting…' : 'Offline (is Freenet running?)'}
          </span>
        </div>

        <div className="flex-1 overflow-y-auto px-3 py-2 space-y-0.5" role="log" aria-live="polite">
          {messages.length === 0 && <p className="text-neutral-500">No messages yet. Say hi.</p>}
          {messages.map((m) => (
            <div key={m.id} className="leading-relaxed break-words">
              <span className="text-neutral-500">[{clock(m.ts)}]</span>{' '}
              <span className={`${nickColor(m.peer_id)} font-semibold`}>
                {m.nick || 'anon'}
                {m.peer_id === myPeerId && ' (you)'}
              </span>
              <span className="text-neutral-500">:</span> <span className="text-neutral-200 font-sans">{m.text}</span>
            </div>
          ))}
          <div ref={bottomRef} />
        </div>

        <form
          className="p-2 border-t border-neutral-800 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={MAX_TEXT_LEN}
            placeholder="Message #lobby (public, anyone can read it)"
            aria-label="Message"
            className="flex-1 bg-neutral-950 border border-neutral-800 rounded-md px-3 py-1.5 text-neutral-100 placeholder:text-neutral-500 focus:outline-none focus:border-emerald-500/70 font-sans"
          />
          <button
            type="submit"
            disabled={!draft.trim()}
            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-neutral-950 rounded flex items-center gap-1.5 font-semibold cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            Send
          </button>
        </form>
        {error && <p className="px-3 pb-2 text-rose-400">{error}</p>}
      </div>

      <aside className="w-64 border-l border-neutral-800 flex flex-col">
        <div className="px-3 py-2 bg-neutral-900/70 border-b border-neutral-800 flex items-center gap-1.5 text-neutral-200 font-semibold">
          <Radio className="w-3.5 h-3.5 text-rose-400" />
          Live radios
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-2">
          {stations.length === 0 && <p className="text-neutral-500">Nobody is broadcasting publicly.</p>}
          {stations.map((s) => (
            <div key={s.peer_id} className="p-2 rounded border border-neutral-800 bg-neutral-900/50">
              <div className="text-neutral-100 font-semibold truncate">{s.station_name || 'Untitled station'}</div>
              <div className="text-[11px] text-neutral-400 truncate">
                {s.dj_name}
                {s.genre && ` · ${s.genre}`}
              </div>
              <button
                onClick={() => onListen(s.link)}
                className="mt-1.5 px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40 hover:bg-rose-500/30 flex items-center gap-1 cursor-pointer"
              >
                <Headphones className="w-3 h-3" />
                Listen
              </button>
            </div>
          ))}
        </div>
      </aside>
    </div>
  );
};
