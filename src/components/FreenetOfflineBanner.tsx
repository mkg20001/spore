import { useState } from 'react';
import { RadioTower, RefreshCw, X } from 'lucide-react';
import { lobby } from '../lib/freenetLobby';
import { useFreenetOnline } from '../lib/useFreenetOnline';

/** Shown on every tab while the Freenet node can't be reached; goes away by itself once it can. */
export function FreenetOfflineBanner() {
  const online = useFreenetOnline();
  const [checking, setChecking] = useState(false);
  if (online !== false) return null;

  const checkAgain = async () => {
    setChecking(true);
    // A refused connection fails at once: keep "Checking…" up long enough to be seen.
    await Promise.allSettled([lobby.connect(), new Promise((r) => setTimeout(r, 600))]);
    setChecking(false);
  };

  return (
    <section
      role="alert"
      className="shrink-0 px-6 py-6 flex items-center justify-center gap-6 bg-gradient-to-b from-rose-950/60 to-neutral-950 border-b border-rose-900/60"
    >
      <div className="relative shrink-0" aria-hidden="true">
        <RadioTower className="w-20 h-20 text-neutral-500" strokeWidth={1.25} />
        <X className="absolute -right-2 -bottom-1 w-9 h-9 p-1 rounded-full bg-rose-600 text-white border-4 border-neutral-950" strokeWidth={3.5} />
      </div>
      <div>
        <h1 className="text-2xl font-extrabold tracking-tight text-neutral-100">Freenet is not running</h1>
        <p className="mt-1 text-sm text-neutral-300">
          This app requires a freenet node. Learn how to install it{' '}
          <a
            href="https://freenet.org/quickstart"
            target="_blank"
            rel="noopener noreferrer"
            className="text-cyan-400 hover:text-cyan-300 underline"
          >
            here
          </a>
        </p>
        <button
          onClick={() => void checkAgain()}
          disabled={checking}
          className="mt-3 px-3 py-1.5 rounded flex items-center gap-2 text-xs font-mono font-semibold bg-neutral-800 hover:bg-neutral-700 text-neutral-100 border border-neutral-700 cursor-pointer disabled:opacity-60 disabled:cursor-default"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
          {checking ? 'Checking…' : 'Check again'}
        </button>
      </div>
    </section>
  );
}
