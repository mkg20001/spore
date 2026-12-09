import { FC } from 'react';
import { Settings } from 'lucide-react';
import { getRtcBackend, setRtcBackend, webviewHasWebRtc, RtcBackend } from '../lib/rtc';

export const SettingsView: FC = () => {
  const hasWebviewRtc = webviewHasWebRtc();

  return (
    <div className="flex-1 overflow-auto p-6 font-mono text-xs text-neutral-300">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-neutral-100 mb-6">
        <Settings className="w-4 h-4 text-emerald-400" />
        Settings
      </h2>

      <section className="max-w-xl bg-neutral-900/60 border border-neutral-800 rounded-md p-4 space-y-3">
        <h3 className="text-[11px] uppercase tracking-wider text-neutral-400 font-semibold">Network</h3>
        <label className="flex items-center justify-between gap-4">
          <span>WebRTC implementation</span>
          <select
            value={getRtcBackend()}
            onChange={(e) => {
              setRtcBackend(e.target.value as RtcBackend);
              // Connections are made with the backend that was active when they opened; restart cleanly.
              window.location.reload();
            }}
            className="bg-neutral-950 text-neutral-200 border border-neutral-800 rounded px-2 py-1 focus:outline-none focus:border-emerald-500/70"
          >
            <option value="auto">Auto (currently {hasWebviewRtc ? 'webview' : 'Rust'})</option>
            <option value="webview" disabled={!hasWebviewRtc}>
              Webview{hasWebviewRtc ? '' : ' (not available in this webview)'}
            </option>
            <option value="rust">Rust (built-in)</option>
          </select>
        </label>
        <p className="text-[11px] text-neutral-500 font-sans leading-relaxed">
          Used for P2P transfers and Spore Radio. <b>Auto</b> uses the webview's own WebRTC when it has one and the
          built-in Rust implementation otherwise (e.g. on Linux, where WebKitGTK ships without WebRTC). Both work with
          peers on the other one. Changing this reloads the app, which interrupts running transfers and broadcasts.
        </p>
      </section>
    </div>
  );
};
