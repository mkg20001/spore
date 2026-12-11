import { FC, useEffect, useState } from 'react';
import { Settings } from 'lucide-react';
import { getRtcBackend, setRtcBackend, webviewHasWebRtc, RtcBackend } from '../lib/rtc';
import { DEFAULT_LOCAL_NODE, getLibp2pSettings, libp2p, Libp2pInfo, Libp2pSettings, RuntimeUpdate, setLibp2pSettings } from '../lib/libp2p';
import { Libp2pGraph } from './Libp2pGraph';

const inputClass =
  'bg-neutral-950 text-neutral-200 border border-neutral-800 rounded px-2 py-1 focus:outline-none focus:border-emerald-500/70';

const buttonClass =
  'px-3 py-1.5 rounded border border-neutral-700 hover:border-emerald-500/70 text-neutral-200 cursor-pointer disabled:opacity-40 disabled:cursor-default';

/** Checks libp2p-rtc's nightly for a newer rtc-node and installs it on request. Startup installs
 * updates too; this is for picking one up without restarting Spore. */
const RuntimeUpdateControls: FC<{ onUpdated: (info: Libp2pInfo) => void }> = ({ onUpdated }) => {
  const [check, setCheck] = useState<RuntimeUpdate | null>(null);
  const [busy, setBusy] = useState<'checking' | 'updating' | null>(null);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);

  const run = async (what: 'checking' | 'updating', task: () => Promise<void>) => {
    setBusy(what);
    setMessage(null);
    try {
      await task();
    } catch (err) {
      setMessage({ text: String(err), error: true });
    } finally {
      setBusy(null);
    }
  };
  const short = (sha: string | null) => (sha ? sha.slice(0, 12) : 'none');

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <button
          className={buttonClass}
          disabled={busy !== null}
          onClick={() =>
            run('checking', async () => {
              const result = await libp2p.checkRuntimeUpdate();
              setCheck(result);
              if (!result.available) setMessage({ text: `Up to date (${short(result.installed)}).` });
            })
          }
        >
          {busy === 'checking' ? 'Checking…' : 'Check for libp2p-rtc runtime update'}
        </button>
        {check?.available && (
          <button
            className={buttonClass}
            disabled={busy !== null}
            onClick={() =>
              run('updating', async () => {
                onUpdated(await libp2p.updateRuntime());
                setCheck(null);
                setMessage({ text: `Updated to ${short(check.latest)}; the node restarted.` });
              })
            }
          >
            {busy === 'updating' ? 'Updating…' : 'Update libp2p-rtc runtime to latest version'}
          </button>
        )}
      </div>
      {check?.available && busy === null && (
        <p className="text-[11px] text-neutral-500">
          Installed {short(check.installed)}; latest {short(check.latest)}, built{' '}
          {new Date(check.latestBuilt).toLocaleString()}. Updating restarts the node, which ends open transfers and
          radio.
        </p>
      )}
      {message && <p className={`text-[11px] ${message.error ? 'text-rose-400' : 'text-neutral-500'}`}>{message.text}</p>}
    </div>
  );
};

/** libp2p mode options; saving restarts the app like the backend switch does. */
const Libp2pSection: FC = () => {
  const [settings, setSettings] = useState<Libp2pSettings>(getLibp2pSettings);
  const [relaysText, setRelaysText] = useState(settings.relays.join('\n'));
  const [info, setInfo] = useState<Libp2pInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    libp2p.start().then(setInfo, (err) => setError(String(err)));
  }, []);

  const save = () => {
    const relays = relaysText
      .split('\n')
      .map((r) => r.trim())
      .filter(Boolean);
    setLibp2pSettings({ ...settings, relays });
    window.location.reload();
  };
  const toggle = (key: 'relayForOthers' | 'torFallback' | 'onionOnly', label: string, hint: string, disabled = false) => (
    <label className={`flex items-start gap-2 ${disabled ? 'opacity-40' : ''}`}>
      <input
        type="checkbox"
        className="mt-0.5"
        checked={settings[key]}
        disabled={disabled}
        onChange={(e) => setSettings({ ...settings, [key]: e.target.checked })}
      />
      <span>
        {label}
        <span className="block text-[11px] text-neutral-500 font-sans">{hint}</span>
      </span>
    </label>
  );

  const builtin = settings.node === 'builtin';
  const choice = (node: Libp2pSettings['node'], label: string, hint: string) => (
    <label className="flex items-start gap-2">
      <input
        type="radio"
        name="libp2p-node"
        className="mt-0.5"
        checked={settings.node === node}
        onChange={() => setSettings({ ...settings, node })}
      />
      <span>
        {label}
        <span className="block text-[11px] text-neutral-500 font-sans">{hint}</span>
      </span>
    </label>
  );

  return (
    <section className="max-w-xl bg-neutral-900/60 border border-neutral-800 rounded-md p-4 space-y-3 mt-4">
      <h3 className="text-[11px] uppercase tracking-wider text-neutral-400 font-semibold">libp2p</h3>
      <fieldset className="space-y-2">
        {choice('builtin', 'Use built-in node', 'Spore runs its own rtc-node, keeps it up to date, and stops it when it exits.')}
        {choice(
          'local',
          'Use local rtc-node',
          'Connect to an rtc-node you run on this machine, shared with other apps. The first time, it asks you in your browser to allow Spore.'
        )}
        {!builtin && (
          <input
            value={settings.localNodeUrl}
            onChange={(e) => setSettings({ ...settings, localNodeUrl: e.target.value.trim() })}
            placeholder={DEFAULT_LOCAL_NODE}
            className={`${inputClass} w-full text-[11px]`}
          />
        )}
      </fieldset>
      {builtin && (
        <label className="block space-y-1">
          <span>Relays (one multiaddr per line, ending in /p2p/&lt;id&gt;)</span>
          <textarea
            value={relaysText}
            onChange={(e) => setRelaysText(e.target.value)}
            rows={3}
            disabled={settings.onionOnly}
            placeholder="/dns4/relay.example.org/udp/4001/quic-v1/p2p/12D3KooW…"
            className={`${inputClass} w-full text-[11px] resize-y`}
          />
          <span className="block text-[11px] text-neutral-500 font-sans">
            The node starts from these and reserves slots on relays so peers can reach us behind a NAT. The
            default is free-network's public relay.
          </span>
        </label>
      )}
      {builtin &&
        toggle(
          'relayForOthers',
          'Relay for other peers',
          'When this machine is publicly reachable, carry traffic for peers that can’t connect directly. Metered: peers repay with relaying or proof-of-work.',
          settings.onionOnly
        )}
      {toggle('torFallback', 'Tor fallback', 'Reach peers over Tor when nothing else works. Slow, but needs no relay.', settings.onionOnly)}
      {toggle(
        'onionOnly',
        'Onion-only privacy mode',
        'Use a Tor-only identity, so peers and the directory never see your IP address. Its peer ID is new each time Spore starts. No relays or direct connections for Spore’s own traffic.'
      )}
      <button
        onClick={save}
        className="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-neutral-950 font-semibold cursor-pointer"
      >
        Save and restart
      </button>
      {builtin && <RuntimeUpdateControls onUpdated={setInfo} />}
      <div>
        <button className={buttonClass} onClick={() => libp2p.openAdmin().catch((err) => setError(String(err)))}>
          Open rtc-node interface in browser
        </button>
      </div>
      {info && (
        <div className="space-y-1">
          <span className="text-[11px] uppercase tracking-wider text-neutral-400 font-semibold">Connections</span>
          <Libp2pGraph />
        </div>
      )}
      <div className="text-[11px] text-neutral-500 break-all">
        {error && <p className="text-rose-400">libp2p failed to start: {error}</p>}
        {info && (
          <>
            <p>
              PeerId: <span className="text-neutral-300">{info.peerId}</span>
            </p>
            <p>
              Hint: <span className="text-neutral-400">{info.hint}</span>
            </p>
            {info.warnings.map((w) => (
              <p key={w} className="text-amber-400">
                {w}
              </p>
            ))}
          </>
        )}
      </div>
    </section>
  );
};

export const SettingsView: FC = () => {
  const hasWebviewRtc = webviewHasWebRtc();
  const backend = getRtcBackend();

  return (
    <div className="flex-1 overflow-auto p-6 font-mono text-xs text-neutral-300">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-neutral-100 mb-6">
        <Settings className="w-4 h-4 text-emerald-400" />
        Settings
      </h2>

      <section className="max-w-xl bg-neutral-900/60 border border-neutral-800 rounded-md p-4 space-y-3">
        <h3 className="text-[11px] uppercase tracking-wider text-neutral-400 font-semibold">Network</h3>
        <label className="flex items-center justify-between gap-4">
          <span>Connection backend</span>
          <select
            value={backend}
            onChange={(e) => {
              setRtcBackend(e.target.value as RtcBackend);
              // Connections are made with the backend that was active when they opened; restart cleanly.
              window.location.reload();
            }}
            className={inputClass}
          >
            <option value="auto">Auto (currently {hasWebviewRtc ? 'webview' : 'Rust'} WebRTC)</option>
            <option value="webview" disabled={!hasWebviewRtc}>
              Webview WebRTC{hasWebviewRtc ? '' : ' (not available in this webview)'}
            </option>
            <option value="rust">Rust WebRTC (built-in)</option>
            <option value="libp2p">libp2p (experimental)</option>
          </select>
        </label>
        <p className="text-[11px] text-neutral-500 font-sans leading-relaxed">
          Used for P2P transfers and Spore Radio. <b>Auto</b> uses the webview's own WebRTC when it has one and the
          built-in Rust implementation otherwise (e.g. on Linux, where WebKitGTK ships without WebRTC). Both work with
          peers on the other one. <b>libp2p</b> connects to other libp2p peers directly, through relays or over Tor,
          with no STUN or TURN servers; peers without it are still reached over WebRTC. Changing this reloads the app,
          which interrupts running transfers and broadcasts.
        </p>
      </section>

      {backend === 'libp2p' && <Libp2pSection />}
    </div>
  );
};
