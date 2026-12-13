import { FC, ReactNode } from 'react';
import { LucideIcon, Sliders } from 'lucide-react';

interface StationHeaderProps {
  icon: LucideIcon;
  /** On air (broadcasting) or live (listening): glows and pulses. */
  active: boolean;
  title: string;
  /** Badge next to the title: pulsing red while `active`, grey otherwise. */
  badge: string;
  /** Shows a settings button next to the badge. */
  onSettings?: () => void;
  /** Items of the line under the title, joined by "•". */
  meta: ReactNode[];
  /** Stat boxes on the right; hidden when empty. */
  stats?: { label: string; value: ReactNode }[];
  /** The main button (start/stop). */
  action: ReactNode;
  /** Below the header row, inside the header bar: drawers, banners. */
  children?: ReactNode;
}

/** The station bar at the top of the Broadcast and Listen tabs. */
export const StationHeader: FC<StationHeaderProps> = ({ icon: Icon, active, title, badge, onSettings, meta, stats = [], action, children }) => (
  <div className="bg-neutral-900 border-b border-neutral-800 p-4 shrink-0">
    <div className="max-w-6xl mx-auto flex flex-col md:flex-row md:items-center justify-between gap-4">
      <div className="flex items-center gap-4 min-w-0">
        <div
          className={`w-14 h-14 rounded-xl flex items-center justify-center border transition-all shrink-0 ${
            active ? 'bg-rose-950/60 border-rose-500/80 shadow-[0_0_25px_rgba(244,63,94,0.35)]' : 'bg-neutral-800 border-neutral-700/80'
          }`}
        >
          <Icon className={`w-7 h-7 transition-colors ${active ? 'text-rose-400 animate-pulse' : 'text-neutral-400'}`} />
        </div>

        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <h2 className="text-lg font-bold text-neutral-100 font-mono tracking-tight truncate">{title}</h2>
            {active ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold bg-rose-500/20 text-rose-400 border border-rose-500/50 animate-pulse shrink-0">
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping" />
                {badge}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-neutral-800 text-neutral-400 border border-neutral-700 shrink-0">
                {badge}
              </span>
            )}
            {onSettings && (
              <button
                onClick={onSettings}
                title="Station settings"
                aria-label="Station settings"
                className="p-1 rounded text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800 transition-colors"
              >
                <Sliders className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {meta.length > 0 && (
            <div className="flex items-center gap-2 text-xs text-neutral-400 mt-1 font-mono min-w-0">
              {meta.map((item, i) => (
                <span key={i} className="flex items-center gap-2 min-w-0">
                  {i > 0 && <span className="text-neutral-600">•</span>}
                  <span className="truncate max-w-[220px]">{item}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-3">
        {stats.length > 0 && (
          <div className="hidden sm:flex items-center gap-4 px-3.5 py-2 bg-neutral-950/80 border border-neutral-800 rounded-lg text-xs font-mono">
            {stats.map((stat, i) => (
              <div key={stat.label} className="flex items-center gap-4">
                {i > 0 && <div className="w-px h-6 bg-neutral-800" />}
                <div>
                  <div className="text-neutral-500 text-[10px] uppercase">{stat.label}</div>
                  <div className="font-semibold">{stat.value}</div>
                </div>
              </div>
            ))}
          </div>
        )}
        {action}
      </div>
    </div>
    {children}
  </div>
);
