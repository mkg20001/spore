import { FC, FormEvent, useEffect, useRef, useState } from 'react';
import { Check, Copy, Disc3, Headphones, Mic, Play, Square } from 'lucide-react';
import { FreenetRadioListener, StationInfo } from '../lib/freenetRadio';
import { joinRadioOffer } from '../lib/webrtcSignal';
import type { RadioMeta } from '../lib/libp2pRadio';
import { StationHeader } from './StationHeader';
import { LinerNotesCard } from './LinerNotesCard';
import { pushSessionHistory, type SessionHistoryEntry } from '../lib/linerNotes';

interface ListenViewProps {
  /** A `spore:radio:` link picked in the lobby or opened from outside; prefills the link box. */
  listenLink?: string;
  onListeningChange?: (listening: boolean) => void;
}

const formatSeconds = (secs: number) => {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = String(secs % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

const connStateClass = (state: RTCPeerConnectionState | null) =>
  state === 'connected'
    ? 'text-emerald-400'
    : state === 'failed' || state === 'closed' || state === 'disconnected'
      ? 'text-rose-400'
      : 'text-amber-400';

/** Radio → Listen: tune in to a station by its `spore:radio:` link. */
export const ListenView: FC<ListenViewProps> = ({ listenLink, onListeningChange }) => {
  const listenerRef = useRef<FreenetRadioListener | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const [listenLinkInput, setListenLinkInput] = useState('');
  useEffect(() => {
    if (listenLink) setListenLinkInput(listenLink);
  }, [listenLink]);
  const [isListening, setIsListening] = useState(false);
  const [listenStatus, setListenStatus] = useState<string | null>(null);
  const [listenError, setListenError] = useState<string | null>(null);
  const [listenConnState, setListenConnState] = useState<RTCPeerConnectionState | null>(null);
  const [remoteStation, setRemoteStation] = useState<StationInfo | null>(null);
  const [sessionHistory, setSessionHistory] = useState<SessionHistoryEntry[]>([]);
  const [listenSeconds, setListenSeconds] = useState(0);

  useEffect(() => onListeningChange?.(isListening), [isListening, onListeningChange]);

  useEffect(() => {
    setListenSeconds(0);
    if (!isListening) return;
    const timer = setInterval(() => setListenSeconds((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [isListening]);

  useEffect(() => () => listenerRef.current?.leave(), []);

  const handleListen = async () => {
    if (isListening) {
      listenerRef.current?.leave();
      listenerRef.current = null;
      setIsListening(false);
      setListenStatus(null);
      setListenConnState(null);
      setRemoteStation(null);
      setSessionHistory([]);
      if (remoteAudioRef.current) remoteAudioRef.current.srcObject = null;
      return;
    }
    if (!listenLinkInput.trim()) return;
    setListenError(null);
    setListenStatus('Connecting…');
    setIsListening(true);
    const listener = new FreenetRadioListener();
    listenerRef.current = listener;
    try {
      await listener.join(listenLinkInput.trim(), {
        onStatus: setListenStatus,
        onConnectionState: setListenConnState,
        onStationUpdate: setRemoteStation,
        onStream: (stream) => {
          if (remoteAudioRef.current) {
            remoteAudioRef.current.srcObject = stream;
            void remoteAudioRef.current.play().catch(() => {});
          }
        },
        onError: (err) => {
          setListenError(err);
          setListenStatus(null);
          setIsListening(false);
        },
      });
    } catch (err) {
      setListenError(err instanceof Error ? err.message : String(err));
      setListenStatus(null);
      setIsListening(false);
    }
  };

  const onSubmitLink = (e: FormEvent) => {
    e.preventDefault();
    if (!isListening) void handleListen();
  };

  // --- Manual WebRTC fallback (no Freenet) ---
  const [joinCodeInput, setJoinCodeInput] = useState('');
  const [joinAnswerCode, setJoinAnswerCode] = useState<string | null>(null);
  const [joinAnswerCopied, setJoinAnswerCopied] = useState(false);
  const [joinState, setJoinState] = useState<RTCPeerConnectionState | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);

  useEffect(() => {
    if (!remoteStation || (!isListening && !joinState)) return;
    setSessionHistory((prev) => pushSessionHistory(prev, remoteStation));
  }, [remoteStation, isListening, joinState]);

  const handleJoinRadio = async () => {
    setJoinError(null);
    if (!joinCodeInput.trim()) return;
    try {
      const { pc, answerCode, remoteStream } = await joinRadioOffer(joinCodeInput.trim());
      pc.addEventListener('connectionstatechange', () => setJoinState(pc.connectionState));
      // libp2p radio/2 or WebRTC radio-meta stations send their metadata in the stream.
      setRemoteStation(null);
      setSessionHistory([]);
      pc.addEventListener('station', (e) => setRemoteStation({ ...(e as CustomEvent<RadioMeta>).detail, live: true, ts: Date.now() }));
      setJoinState(pc.connectionState);
      setJoinAnswerCode(answerCode);
      remoteStream.then((stream) => {
        if (remoteAudioRef.current) {
          remoteAudioRef.current.srcObject = stream;
          void remoteAudioRef.current.play().catch((e) => console.warn('[radio] play() failed:', e));
        }
      });
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'That invite code looks invalid or expired.');
    }
  };

  const handleCopyAnswerCode = () => {
    if (!joinAnswerCode) return;
    navigator.clipboard.writeText(joinAnswerCode);
    setJoinAnswerCopied(true);
    setTimeout(() => setJoinAnswerCopied(false), 2000);
  };

  const live = isListening && (remoteStation ? remoteStation.live : listenConnState === 'connected');

  return (
    <div className="flex-1 flex flex-col bg-neutral-950 overflow-hidden font-sans">
      <StationHeader
        icon={Headphones}
        active={live}
        title={remoteStation?.station_name ?? (isListening ? 'Tuning in…' : 'Not tuned in')}
        badge={!isListening ? 'IDLE' : remoteStation ? (remoteStation.live ? 'LIVE' : 'OFFLINE') : 'CONNECTING'}
        meta={
          remoteStation
            ? [
                <>DJ: <b className="text-emerald-400">@{remoteStation.dj_name}</b></>,
                <span className="text-neutral-300">{remoteStation.genre}</span>,
              ]
            : []
        }
        stats={
          isListening
            ? [
                { label: 'Listening', value: <span className="text-neutral-200">{formatSeconds(listenSeconds)}</span> },
                {
                  label: 'Connection',
                  value: <span className={connStateClass(listenConnState)}>{listenConnState ?? 'starting'}</span>,
                },
              ]
            : []
        }
        action={
          <button
            onClick={() => void handleListen()}
            disabled={!isListening && !listenLinkInput.trim()}
            className={`px-5 py-2.5 rounded-lg font-mono text-xs font-bold flex items-center gap-2 transition-all cursor-pointer shadow-lg disabled:opacity-40 disabled:cursor-not-allowed ${
              isListening
                ? 'bg-rose-600 hover:bg-rose-500 text-white shadow-rose-900/30'
                : 'bg-cyan-600 hover:bg-cyan-500 text-neutral-950 shadow-cyan-950/40'
            }`}
          >
            {isListening ? (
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

      <div className="flex-1 overflow-y-auto p-4 md:p-6">
        <div className="max-w-6xl mx-auto grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 flex flex-col gap-5">
            {/* Station link */}
            <form onSubmit={onSubmitLink} className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-4 shadow-sm">
              <label htmlFor="listen-link" className="text-xs font-mono text-neutral-400 uppercase font-semibold block mb-3">
                Station Link
              </label>
              <input
                id="listen-link"
                type="text"
                value={listenLinkInput}
                onChange={(e) => setListenLinkInput(e.target.value)}
                disabled={isListening}
                placeholder="spore:radio:sp-..."
                className="w-full bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-2 font-mono text-xs text-neutral-100 focus:outline-none focus:border-cyan-500 disabled:opacity-60"
              />
              {!isListening && (
                <p className="mt-2 text-[11px] font-mono text-neutral-500">
                  Paste the link a friend shared and press Listen, or pick a station in #lobby.
                </p>
              )}
              {listenStatus && <div className="mt-2 text-[11px] font-mono text-neutral-400">{listenStatus}</div>}
              {listenError && <div className="mt-2 text-[11px] font-mono text-rose-400">{listenError}</div>}
            </form>

            {/* Now playing */}
            <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-5 shadow-sm">
              <div className="flex items-center justify-between gap-2 mb-4">
                <span className="text-xs font-mono text-neutral-400 uppercase font-semibold">Now Playing</span>
                {live && remoteStation?.on_mic && (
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
                    {remoteStation?.now_playing || (isListening ? 'Waiting for the station…' : 'Nothing yet')}
                  </div>
                  {remoteStation && (
                    <div className="text-sm font-medium text-emerald-400 truncate mt-0.5">on {remoteStation.station_name}</div>
                  )}
                  <audio ref={remoteAudioRef} autoPlay controls className="w-full mt-4" />
                </div>
              </div>
            </div>

            <LinerNotesCard
              trackNotes={remoteStation?.track_notes}
              playlistNotes={remoteStation?.playlist_notes}
              folder={remoteStation?.folder}
              history={sessionHistory}
            />
          </div>

          {/* Manual WebRTC fallback (without Freenet) */}
          <details className="bg-neutral-900/50 border border-neutral-800/80 rounded-xl p-4 text-xs self-start">
            <summary className="font-mono font-semibold text-neutral-400 hover:text-neutral-200 cursor-pointer select-none">
              Advanced: Join by Invite Code (without Freenet)
            </summary>
            <div className="mt-4 space-y-2">
              <div className="flex items-center gap-2">
                <textarea
                  value={joinCodeInput}
                  onChange={(e) => setJoinCodeInput(e.target.value)}
                  placeholder="Paste invite code here…"
                  aria-label="Invite code"
                  rows={2}
                  className="flex-1 bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-2 font-mono text-[10px] text-neutral-100 resize-none focus:outline-none focus:border-cyan-500"
                />
                <button
                  onClick={handleJoinRadio}
                  disabled={!joinCodeInput.trim()}
                  className="px-3 py-2 rounded-lg font-mono text-xs font-semibold bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-neutral-950 shrink-0 cursor-pointer"
                >
                  Join
                </button>
              </div>
              {joinError && <p className="text-xs text-rose-400 font-mono">{joinError}</p>}
              {joinAnswerCode && (
                <div className="flex items-center gap-2">
                  <textarea
                    readOnly
                    value={joinAnswerCode}
                    aria-label="Answer code"
                    rows={2}
                    className="flex-1 bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-2 font-mono text-[10px] text-neutral-400 resize-none"
                  />
                  <button
                    onClick={handleCopyAnswerCode}
                    className="px-3 py-2 rounded-lg font-mono text-xs bg-neutral-800 hover:bg-neutral-700 text-neutral-100 border border-neutral-700 flex items-center gap-1.5 shrink-0 cursor-pointer"
                  >
                    {joinAnswerCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    {joinAnswerCopied ? 'Copied' : 'Copy'}
                  </button>
                </div>
              )}
              {joinState && (
                <div className="text-[11px] font-mono text-neutral-400">
                  Manual WebRTC: <span className={connStateClass(joinState)}>{joinState}</span>
                </div>
              )}
            </div>
          </details>
        </div>
      </div>
    </div>
  );
};
