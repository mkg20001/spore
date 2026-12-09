import { FC, useEffect, useState } from 'react';
import { DEFAULT_RELAYS, libp2p, Libp2pStatus } from '../lib/libp2p';

const W = 560;
const H = 320;
const ME = { x: W / 2, y: 175 };
const REFRESH_MS = 2000;

/** PeerIds of the built-in relays, to label them by name. */
const KNOWN_RELAYS = new Map(DEFAULT_RELAYS.map((a) => [a.split('/p2p/').pop()!, 'free-network relay']));

const shortId = (id: string) => `${id.slice(0, 8)}…${id.slice(-4)}`;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < units.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

type Path = 'direct' | 'tor' | 'relayed';
const STYLE: Record<Path, { stroke: string; dash?: string; label: string }> = {
  direct: { stroke: '#34d399', label: 'direct' },
  relayed: { stroke: '#fbbf24', dash: '6 4', label: 'through a relay' },
  tor: { stroke: '#a78bfa', dash: '2 4', label: 'over Tor' },
};

/** Live map of the libp2p node: relays on top, peers below, edges by how each peer is reached. */
export const Libp2pGraph: FC = () => {
  const [status, setStatus] = useState<Libp2pStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const refresh = () =>
      libp2p.status().then(
        (s) => alive && (setStatus(s), setError(null)),
        (e) => alive && setError(String(e))
      );
    void refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  if (error) return <p className="text-[11px] text-rose-400">Network status unavailable: {error}</p>;
  if (!status) return <p className="text-[11px] text-neutral-500">Starting libp2p…</p>;

  // Relays: those we hold a slot on, plus any a connection goes through.
  const relayIds = new Set(status.reservations);
  for (const c of status.connections) if (c.kind.type === 'relayed') relayIds.add(c.kind.relay);
  const relays = [...relayIds];
  // Peers: everyone else we're connected to, with the best way we reach them.
  const rank: Record<Path, number> = { direct: 3, tor: 2, relayed: 1 };
  const peers = new Map<string, { path: Path; relay?: string; addr: string }>();
  for (const c of status.connections) {
    if (relayIds.has(c.peer)) continue;
    const path = c.kind.type;
    const current = peers.get(c.peer);
    if (!current || rank[path] > rank[current.path]) {
      peers.set(c.peer, { path, relay: c.kind.type === 'relayed' ? c.kind.relay : undefined, addr: c.addr });
    }
  }

  const relayPos = new Map(relays.map((id, i) => [id, { x: (W * (i + 1)) / (relays.length + 1), y: 48 }]));
  const peerList = [...peers.entries()];
  const peerPos = new Map(
    peerList.map(([id], i) => {
      const angle = Math.PI * (0.12 + (0.76 * (i + 0.5)) / peerList.length);
      return [id, { x: ME.x + 220 * Math.cos(angle), y: ME.y + 105 * Math.sin(angle) }];
    })
  );
  const connectedTo = new Set(status.connections.map((c) => c.peer));
  const traffic = (id: string) => {
    const t = status.traffic[id];
    return t && (t.sent > 0 || t.received > 0) ? `↑${formatBytes(t.sent)} ↓${formatBytes(t.received)}` : '';
  };

  return (
    <div className="space-y-2">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full bg-neutral-950 border border-neutral-800 rounded" role="img"
        aria-label={`libp2p connections: ${relays.length} relays, ${peers.size} peers`}>
        {relays.map((id) => {
          const p = relayPos.get(id)!;
          return (
            <line key={`r-${id}`} x1={ME.x} y1={ME.y} x2={p.x} y2={p.y} stroke={connectedTo.has(id) ? '#737373' : '#404040'}
              strokeWidth={1.5} strokeDasharray={connectedTo.has(id) ? undefined : '3 3'} />
          );
        })}
        {peerList.map(([id, { path, relay }]) => {
          const p = peerPos.get(id)!;
          const style = STYLE[path];
          const via = relay ? relayPos.get(relay) : undefined;
          const points = via ? `${ME.x},${ME.y} ${via.x},${via.y} ${p.x},${p.y}` : `${ME.x},${ME.y} ${p.x},${p.y}`;
          return (
            <polyline key={`p-${id}`} points={points} fill="none" stroke={style.stroke} strokeWidth={2}
              strokeDasharray={style.dash} opacity={0.85} />
          );
        })}

        {relays.map((id) => {
          const p = relayPos.get(id)!;
          const balance = status.balances[id];
          return (
            <g key={`rn-${id}`}>
              <rect x={p.x - 9} y={p.y - 9} width={18} height={18} rx={3} fill="#262626" stroke="#fbbf24" />
              <text x={p.x} y={p.y - 15} textAnchor="middle" className="fill-neutral-200 text-[10px]">
                {KNOWN_RELAYS.get(id) ?? `relay ${shortId(id)}`}
                {status.reservations.includes(id) ? ' · slot reserved' : ''}
              </text>
              <text x={p.x} y={p.y + 22} textAnchor="middle" className="fill-neutral-500 text-[9px]">
                {[traffic(id), balance ? `credit ${balance > 0 ? '+' : '−'}${formatBytes(Math.abs(balance))}` : '']
                  .filter(Boolean)
                  .join(' · ')}
              </text>
            </g>
          );
        })}
        {peerList.map(([id]) => {
          const p = peerPos.get(id)!;
          return (
            <g key={`pn-${id}`}>
              <circle cx={p.x} cy={p.y} r={7} fill="#262626" stroke="#e5e5e5" />
              <text x={p.x} y={p.y + 19} textAnchor="middle" className="fill-neutral-300 text-[10px]">
                {shortId(id)}
              </text>
              <text x={p.x} y={p.y + 30} textAnchor="middle" className="fill-neutral-500 text-[9px]">
                {traffic(id)}
              </text>
            </g>
          );
        })}
        <circle cx={ME.x} cy={ME.y} r={11} fill="#065f46" stroke="#34d399" strokeWidth={2} />
        <text x={ME.x} y={ME.y + 4} textAnchor="middle" className="fill-emerald-100 text-[9px] font-bold">
          you
        </text>
        {relays.length === 0 && peerList.length === 0 && (
          <text x={W / 2} y={ME.y + 40} textAnchor="middle" className="fill-neutral-500 text-[11px]">
            No connections yet
          </text>
        )}
      </svg>

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-neutral-500">
        {(Object.keys(STYLE) as Path[]).map((path) => (
          <span key={path} className="flex items-center gap-1">
            <svg width="22" height="6" aria-hidden>
              <line x1="0" y1="3" x2="22" y2="3" stroke={STYLE[path].stroke} strokeWidth="2" strokeDasharray={STYLE[path].dash} />
            </svg>
            {STYLE[path].label}
          </span>
        ))}
        <span>Traffic: channel bytes sent ↑ / received ↓ since start. Refreshes every 2 s.</span>
      </div>

      {status.connections.length > 0 && (
        <details className="text-[10px] text-neutral-500">
          <summary className="cursor-pointer">{status.connections.length} open connection(s)</summary>
          <ul className="mt-1 space-y-0.5 break-all">
            {status.connections.map((c, i) => (
              <li key={i}>
                <span className="text-neutral-300">{KNOWN_RELAYS.get(c.peer) ?? shortId(c.peer)}</span> {c.kind.type}
                {c.kind.type === 'relayed' ? ` via ${shortId(c.kind.relay)}` : ''} — {c.addr}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
};
