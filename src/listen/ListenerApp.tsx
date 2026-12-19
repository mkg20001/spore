import { FormEvent, useEffect, useRef, useState } from 'react';
import { Disc3, Headphones, Mic, Play, Square } from 'lucide-react';
import { StationHeader } from '../components/StationHeader';
import { LinerNotesCard } from '../components/LinerNotesCard';
import { pushSessionHistory, type SessionHistoryEntry } from '../lib/linerNotes';
import { isLibp2pInvite, shortPeer, type RadioMeta } from '../lib/libp2pRadio';
import { ConnState, opusUnsupported, Route, startNode, tuneIn } from './radio';

const formatSeconds = (secs: number) => {
  const m = Math.floor(secs / 60);
  return `${m}:${String(secs % 60).padStart(2, '0')}`;
};


/** The invite in the page's #fragment, so a link can carry it: listen/#lp2p:… */
const inviteFromHash = () => decodeURIComponent(location.hash.slice(1));

const peerOf = (invite: string): string | null => {
  try {
    return (JSON.parse(atob(invite.trim().slice('lp2p:'.length))) as { peer?: string }).peer ?? null;
  } catch {
    return null;
  }
};

/** A standalone Spore radio listener: paste an `lp2p:` invite, listen in the browser. */
export function ListenerApp() {
  const [invite, setInvite] = useState(inviteFromHash);
  const [listening, setListening] = useState(false);
  const [state, setState] = useState<ConnState | null>(null);
  const [route, setRoute] = useState<Route | null>(null);
  const [lost, setLost] = useState(0);
  const [station, setStation] = useState<RadioMeta | null>(null);
  const [sessionHistory, setSessionHistory] = useState<SessionHistoryEntry[]>([]);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [myPeer, setMyPeer] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const stopRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const onHash = () => setInvite(inviteFromHash());
    addEventListener('hashchange', onHash);
    void opusUnsupported().then((why) => why && setError(why));
    // Start the node right away: tuning in is faster once it has reached a relay.
    startNode()
      .then((node) => setMyPeer(node.peerId))
      .catch((err) => setError(`Starting libp2p-rtc failed: ${err instanceof Error ? err.message : String(err)}`));
    return () => removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    setSeconds(0);
    if (!listening) return;
    const timer = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [listening]);

  useEffect(() => () => stopRef.current?.(), []);

  const stop = () => {
    stopRef.current?.();
    stopRef.current = null;
    setListening(false);
    setState(null);
    setRoute(null);
    setLost(0);
    setStation(null);
    setSessionHistory([]);
    if (audioRef.current) audioRef.current.srcObject = null;
  };

  const listen = async () => {
    if (listening) return stop();
    if (!isLibp2pInvite(invite)) {
      setError('That is not a libp2p invite: it starts with "lp2p:". In Spore: Radio FM → Broadcast → Advanced → Generate Invite Code (libp2p mode).');
      return;
    }
    setError(null);
    setListening(true);
    setState('connecting');
    try {
      const { stream, stop: stopTuning } = await tuneIn(invite, {
        onState: setState,
        onRoute: setRoute,
        onLost: (n) => setLost((l) => l + n),
        onStation: setStation,
      });
      stopRef.current = stopTuning;
      if (audioRef.current) {
        audioRef.current.srcObject = stream;
        void audioRef.current.play().catch(() => {});
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The broadcaster's node is up but nothing on it takes radio listeners: Spore isn't
      // broadcasting (any more), or the invite is from an earlier broadcast.
      setError(
        /refused the channel/.test(message)
          ? `The broadcaster isn't broadcasting this any more: ask for a new invite code. (${message})`
          : message
      );
      setListening(false);
      setState(null);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!listening) void listen();
  };

  const broadcaster = peerOf(invite);
  const live = listening && state === 'connected';

  useEffect(() => {
    if (!listening || !station) return;
    setSessionHistory((prev) => pushSessionHistory(prev, station));
  }, [listening, station]);

  return (
    <div className="h-screen flex flex-col bg-neutral-950 text-neutral-100 overflow-hidden font-sans">
      <StationHeader
        icon={Headphones}
        active={live}
        title={listening ? station?.station_name || 'Spore Radio' : 'Not tuned in'}
        badge={!listening ? 'IDLE' : state === 'connected' ? 'LIVE' : state === 'connecting' ? 'CONNECTING' : 'OFFLINE'}
        meta={
          listening && broadcaster
            ? [
                ...(station?.dj_name ? [<>DJ: <b className="text-emerald-400">@{station.dj_name}</b></>] : []),
                ...(station?.genre ? [<span className="text-neutral-300">{station.genre}</span>] : []),
                <span title={broadcaster}>
                  Broadcaster <b className="text-emerald-400">{shortPeer(broadcaster)}</b>
                </span>,
                <span className="text-neutral-300">{route === 'relay' ? 'via relay' : route === 'direct' ? 'direct' : '…'}</span>,
              ]
            : []
        }
        stats={
          listening
            ? [
                { label: 'Listening', value: <span className="text-neutral-200">{formatSeconds(seconds)}</span> },
                {
                  label: 'Connection',
                  value: (
                    <span className={state === 'connected' ? 'text-emerald-400' : state === 'connecting' ? 'text-amber-400' : 'text-rose-400'}>
                      {state}
                    </span>
                  ),
                },
                ...(route === 'relay' ? [{ label: 'Lost Frames', value: <span className="text-amber-400">{lost}</span> }] : []),
              ]
            : []
        }
        action={
          <button
            onClick={() => void listen()}
            disabled={!listening && !invite.trim()}
            className={`px-5 py-2.5 rounded-lg font-mono text-xs font-bold flex items-center gap-2 transition-all cursor-pointer shadow-lg disabled:opacity-40 disabled:cursor-not-allowed ${
              listening ? 'bg-rose-600 hover:bg-rose-500 text-white shadow-rose-900/30' : 'bg-cyan-600 hover:bg-cyan-500 text-neutral-950 shadow-cyan-950/40'
            }`}
          >
            {listening ? (
              <>
                <Square className="w-4 h-4 fill-current" />
                Stop Listening
              </>
            ) : (
              <>
                <Play className="w-4 h-4 fill-current" />
                Listen
              </>
            )}
          </button>
        }
      />

      <main className="flex-1 overflow-y-auto p-4 md:p-6">
        <div className="max-w-6xl mx-auto flex flex-col gap-5">
          <form onSubmit={onSubmit} className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-4 shadow-sm">
            <label htmlFor="invite" className="text-xs font-mono text-neutral-400 uppercase font-semibold block mb-3">
              Invite Code
            </label>
            <textarea
              id="invite"
              value={invite}
              onChange={(e) => setInvite(e.target.value)}
              disabled={listening}
              rows={3}
              placeholder="lp2p:…"
              className="w-full bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-2 font-mono text-[11px] text-neutral-100 resize-none focus:outline-none focus:border-cyan-500 disabled:opacity-60"
            />
            {!listening && (
              <p className="mt-2 text-[11px] font-mono text-neutral-500">
                In Spore (libp2p mode): Radio FM → Broadcast → Advanced → Generate Invite Code, then paste it here.
              </p>
            )}
            {error && <p className="mt-2 text-[11px] font-mono text-rose-400">{error}</p>}
          </form>

          <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-5 shadow-sm">
            <div className="flex items-center justify-between gap-2 mb-4">
              <span className="text-xs font-mono text-neutral-400 uppercase font-semibold">Now Playing</span>
              {live && station?.on_mic && (
                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-rose-500/20 text-rose-400 border border-rose-500/50 animate-pulse shrink-0">
                  <Mic className="w-3 h-3" />
                  DJ ON MIC
                </span>
              )}
            </div>
            <div className="flex flex-col sm:flex-row items-center gap-5">
              <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-lg bg-neutral-800 border border-neutral-700/80 flex items-center justify-center shrink-0 shadow-inner">
                <Disc3 className={`w-12 h-12 text-cyan-400 ${live ? 'animate-spin' : ''}`} style={{ animationDuration: '4s' }} />
              </div>
              <div className="flex-1 min-w-0 w-full text-center sm:text-left">
                <div className="text-lg font-bold text-neutral-100 truncate">
                  {live ? station?.now_playing || 'Live broadcast' : listening ? 'Tuning in…' : 'Nothing yet'}
                </div>
                {live && station?.station_name && (
                  <div className="text-sm font-medium text-emerald-400 truncate mt-0.5">on {station.station_name}</div>
                )}
                <audio ref={audioRef} autoPlay controls className="w-full mt-4" />
              </div>
            </div>
          </div>

          <LinerNotesCard
            trackNotes={station?.track_notes}
            playlistNotes={station?.playlist_notes}
            folder={station?.folder}
            history={sessionHistory}
          />

          <p className="text-[11px] font-mono text-neutral-600">
            Runs a libp2p-rtc node in this page
            {myPeer ? (
              <>
                {' '}
                as <span title={myPeer}>{shortPeer(myPeer)}</span>
              </>
            ) : (
              ' (starting…)'
            )}
            .
          </p>
        </div>
      </main>
    </div>
  );
}
