import { FC, useEffect, useState } from 'react';
import { libp2p } from '../lib/libp2p';

const REFRESH_MS = 2000;

const ADDR_KINDS = {
  relay: 'text-amber-300',
  tor: 'text-violet-300',
  direct: 'text-emerald-300',
} as const;

/** Relayed addrs go through /p2p-circuit (even over an onion relay); onion addrs are tor; the rest are direct. */
export const addrKind = (a: string): keyof typeof ADDR_KINDS =>
  a.includes('/p2p-circuit') ? 'relay' : /\/onion3?\//.test(a) ? 'tor' : 'direct';

/** Live view of the libp2p node: its connection graph (rendered by rtc-node) and its multiaddrs. */
export const Libp2pGraph: FC = () => {
  const [svg, setSvg] = useState<string | null>(null);
  const [addrs, setAddrs] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const refresh = () =>
      Promise.all([libp2p.graphSvg(), libp2p.addrs()]).then(
        ([s, a]) => alive && (setSvg(s), setAddrs(a), setError(null)),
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
  if (svg === null) return <p className="text-[11px] text-neutral-500">Starting libp2p…</p>;

  return (
    <div className="space-y-2">
      {/* An <img>, not inline markup: the SVG carries peer-supplied labels, and images run no scripts. */}
      <img
        src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
        alt="libp2p connection graph"
        className="w-full rounded border border-neutral-800 bg-neutral-950"
      />
      <div className="space-y-1">
        <span className="text-[11px] uppercase tracking-wider text-neutral-400 font-semibold">Multiaddrs</span>
        {addrs?.length ? (
          <ul className="text-[11px] break-all font-mono space-y-0.5">
            {addrs.map((a) => {
              const kind = addrKind(a);
              return (
                <li key={a} className={ADDR_KINDS[kind]}>
                  <span className="opacity-60">[{kind}]</span> {a}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-[11px] text-neutral-500">No addresses yet.</p>
        )}
      </div>
    </div>
  );
};
