import { useEffect, useState } from 'react';
import { Radio } from 'lucide-react';
import { getLibp2pSettings, libp2p, Reachability } from '../lib/libp2p';
import { usingLibp2p } from '../lib/rtc';
import { useFreenetOnline } from '../lib/useFreenetOnline';

const POLL_MS = 5000;

const REACHABILITY: Record<Reachability, { icon: string; title: string }> = {
  public: { icon: 'text-emerald-400 animate-pulse', title: 'reachable directly (open NAT / public IP)' },
  relayed: { icon: 'text-amber-400 animate-pulse', title: 'reachable through relays (behind NAT)' },
  disconnected: { icon: 'text-rose-500', title: 'disconnected' },
};

/** libp2p-rtc's reachability, polled while libp2p mode is on (switching modes reloads the app). */
function useReachability(enabled: boolean): { reachability: Reachability; error: string | null } {
  const [reachability, setReachability] = useState<Reachability>('disconnected');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const poll = () =>
      libp2p.reachability().then(
        (r) => {
          if (stopped) return;
          setReachability(r);
          setError(null);
        },
        (err) => {
          console.warn('[libp2p] reading the node status failed:', err);
          if (stopped) return;
          setReachability('disconnected');
          setError(err instanceof Error ? err.message : String(err));
        }
      );
    void poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [enabled]);
  return { reachability, error };
}

/** The header's network line: Freenet, and libp2p-rtc with its reachability in libp2p mode. */
export function NetworkStatus() {
  const freenetOnline = useFreenetOnline();
  const libp2pMode = usingLibp2p();
  const { reachability, error } = useReachability(libp2pMode);
  const settings = getLibp2pSettings();
  const local = settings.node === 'local';
  const { icon } = REACHABILITY[reachability];
  // A local node's grant may lack `status`: then say why it shows red.
  const state = error ? `status unavailable (${error})` : REACHABILITY[reachability].title;
  const title = `libp2p-rtc, ${local ? `local node ${settings.localNodeUrl}` : 'built-in node'}: ${state}`;
  const freenetTitle = `Freenet: ${freenetOnline === null ? 'connecting' : freenetOnline ? 'connected' : 'not running'}`;
  const freenetColor = freenetOnline === null ? 'text-neutral-400' : freenetOnline ? 'text-emerald-400' : 'text-rose-500';
  return (
    <>
      <div className="flex items-center gap-1.5" title={freenetTitle} aria-label={freenetTitle}>
        <Radio className={`w-3 h-3 ${freenetOnline ? 'animate-pulse' : ''} ${freenetColor}`} />
        <b className={`text-[11px] ${freenetColor}`}>Freenet</b>
      </div>
      {libp2pMode && (
        <div className="flex items-center gap-1.5" title={title} aria-label={title}>
          <Radio className={`w-3 h-3 ${icon}`} />
          <b className="text-[11px] text-sky-400">libp2p-rtc</b>
          {local && (
            <span className="px-1 rounded border border-sky-400/40 text-[9px] text-sky-300/80 uppercase">local</span>
          )}
        </div>
      )}
    </>
  );
}
