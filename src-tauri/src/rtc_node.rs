//! libp2p mode runs `rtc-node` (free-network/libp2p-rtc) next to the app, and the webview drives
//! it over its WebSocket (src/lib/rtcNode.ts, src/lib/libp2p.ts). The binary comes from the
//! repo's rolling `nightly` release, checked against the sha256 digest GitHub lists for it, and
//! runs on a free loopback port behind a random token. Radio audio is Opus, en/decoded here.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

use crate::rtc::{FRAME_SAMPLES, OPUS_CHANNELS, OPUS_RATE};

const RELEASE_API: &str = "https://api.github.com/repos/free-network/libp2p-rtc/releases/tags/nightly";
/// Set to a local rtc-node binary to use it instead of the nightly, e.g. while developing it.
const OVERRIDE_ENV: &str = "SPORE_RTC_NODE";
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
/// Radio progress logs every this many 20 ms frames (5 s).
const RADIO_LOG_EVERY: u64 = 250;

macro_rules! debug {
    ($($arg:tt)*) => { eprintln!("[spore libp2p] {}", format_args!($($arg)*)) };
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Libp2pSettings {
    /// Relays to start from (rtc-node's `--bootstrap`); empty means rtc-node's built-in list.
    relays: Vec<String>,
    relay_for_others: bool,
    /// Spore's own channels use only an onion identity; the node then doesn't relay for others
    /// either. Tor itself is the session's choice (rtc-node protocol v2 and up), not a node flag.
    onion_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    /// The node's WebSocket (protocol v3).
    url: String,
    /// The node's `--token`: Spore sends it in `hello`, which lets it do everything.
    token: String,
    /// Non-fatal problems, e.g. no update check while offline.
    warnings: Vec<String>,
}

struct Running {
    child: Child,
    token: String,
    /// The flags it was started with (without port and token), to tell whether a restart is due.
    args: Vec<String>,
    url: String,
    /// Base of its admin API, e.g. `http://127.0.0.1:41234`.
    admin: String,
}

#[derive(Default)]
pub struct RtcNodeState {
    running: Mutex<Option<Running>>,
    encoder: StdMutex<Option<Encoder>>,
    decoder: StdMutex<Option<opus::Decoder>>,
}

impl RtcNodeState {
    /// Called when the app exits, so the node doesn't outlive it.
    pub fn kill(&self) {
        if let Ok(mut running) = self.running.try_lock()
            && let Some(mut r) = running.take()
        {
            let _ = r.child.start_kill();
        }
    }
}

fn asset_name() -> Result<&'static str, String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Ok("rtc-node-linux-x86_64"),
        ("linux", "aarch64") => Ok("rtc-node-linux-aarch64"),
        ("macos", "aarch64") => Ok("rtc-node-macos-aarch64"),
        ("windows", "x86_64") => Ok("rtc-node-windows-x86_64.exe"),
        (os, arch) => Err(format!("there's no rtc-node build for {os}/{arch}")),
    }
}

#[derive(Deserialize)]
struct Release {
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    digest: Option<String>,
    browser_download_url: String,
    updated_at: String,
}

/// The nightly build for this platform.
struct Latest {
    url: String,
    /// Hex sha256 of the binary.
    sha256: String,
    /// When it was uploaded (ISO 8601).
    built: String,
}

fn http() -> Result<reqwest::Client, String> {
    // GitHub's API refuses requests without a User-Agent.
    reqwest::Client::builder().user_agent("spore").build().map_err(err)
}

async fn latest_asset(name: &str) -> Result<Latest, String> {
    let release: Release = http()?
        .get(RELEASE_API)
        .timeout(CHECK_TIMEOUT)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(err)?
        .json()
        .await
        .map_err(err)?;
    let asset = release.assets.into_iter().find(|a| a.name == name).ok_or_else(|| format!("the nightly release has no {name}"))?;
    let sha256 = asset
        .digest
        .as_deref()
        .and_then(|d| d.strip_prefix("sha256:"))
        .ok_or_else(|| format!("the nightly release lists no sha256 for {name}"))?
        .to_owned();
    Ok(Latest { url: asset.browser_download_url, sha256, built: asset.updated_at })
}

/// Downloads a build and checks it against the digest the release lists.
async fn download(url: &str, sha256: &str) -> Result<Vec<u8>, String> {
    debug!("downloading {url}");
    let bytes = http()?
        .get(url)
        .timeout(DOWNLOAD_TIMEOUT)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(err)?
        .bytes()
        .await
        .map_err(err)?;
    let got = hex(&Sha256::digest(&bytes));
    if got != sha256 {
        return Err(format!("the downloaded rtc-node has sha256 {got}, but the release lists {sha256}"));
    }
    Ok(bytes.to_vec())
}

/// Installs a downloaded build. Write then rename, so a failure never leaves a broken binary.
/// The old binary mustn't be running: Windows can't replace a running executable.
fn install(dir: &Path, name: &str, bytes: &[u8], sha256: &str) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(err)?;
    let dest = dir.join(name);
    let tmp = dest.with_extension("download");
    std::fs::write(&tmp, bytes).map_err(err)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).map_err(err)?;
    }
    std::fs::rename(&tmp, &dest).map_err(err)?;
    std::fs::write(digest_file(dir, name), sha256).map_err(err)?;
    debug!("rtc-node updated to sha256 {sha256}");
    Ok(())
}

fn digest_file(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.sha256"))
}

/// The installed build's sha256, if there is one.
fn installed(dir: &Path, name: &str) -> Option<String> {
    dir.join(name).exists().then(|| std::fs::read_to_string(digest_file(dir, name)).ok()).flatten()
}

fn bin_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(err)?.join("rtc-node"))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The rtc-node to run: the latest nightly, downloaded when it changed. Offline, the one we
/// have keeps working (with a warning).
async fn ensure_binary(dir: &Path, warnings: &mut Vec<String>) -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os(OVERRIDE_ENV) {
        debug!("using {} from {OVERRIDE_ENV}", Path::new(&path).display());
        return Ok(path.into());
    }
    let name = asset_name()?;
    let bin = dir.join(name);
    match latest_asset(name).await {
        Ok(latest) => {
            if installed(dir, name).as_deref() != Some(latest.sha256.as_str()) {
                install(dir, name, &download(&latest.url, &latest.sha256).await?, &latest.sha256)?;
            }
        }
        Err(e) if bin.exists() => {
            debug!("checking for an rtc-node update failed: {e}; using the one we have");
            warnings.push(format!("couldn't check for an rtc-node update ({e}); using the installed one"));
        }
        Err(e) => return Err(format!("downloading rtc-node failed: {e}")),
    }
    Ok(bin)
}

fn node_args(settings: &Libp2pSettings, state_dir: &Path, origin: &str) -> Vec<String> {
    // Spore downloads and updates the binary itself; the node must not swap it out underneath us.
    let mut args = vec!["--state-dir".into(), state_dir.display().to_string(), "--allow-origin".into(), origin.into(), "--auto-update".into(), "false".into()];
    for relay in &settings.relays {
        args.extend(["--bootstrap".into(), relay.clone()]);
    }
    if settings.relay_for_others && !settings.onion_only {
        args.push("--is-relay".into());
    }
    args
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(err)?;
    Ok(hex(&bytes))
}

/// Forwards one of the node's outputs to ours; keeps the last lines to explain a failed start.
fn forward<R: tokio::io::AsyncRead + Unpin + Send + 'static>(out: Option<R>, tail: Arc<StdMutex<Vec<String>>>) {
    let Some(out) = out else { return };
    tauri::async_runtime::spawn(async move {
        let mut lines = BufReader::new(out).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            eprintln!("[rtc-node] {line}");
            let mut tail = tail.lock().expect("tail lock");
            if tail.len() == 20 {
                tail.remove(0);
            }
            tail.push(line);
        }
    });
}

async fn spawn(bin: &Path, args: &[String]) -> Result<Running, String> {
    // A free port: the OS picks one, we release it and hand it to the node.
    let port = std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map_err(err)?.port();
    let token = random_token()?;
    let ws_listen = format!("127.0.0.1:{port}");
    debug!("starting {} {}", bin.display(), args.join(" "));
    let mut child = Command::new(bin)
        .args(args)
        .args(["--ws-listen", &ws_listen, "--token", &token])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("starting {} failed: {e}", bin.display()))?;
    let tail = Arc::new(StdMutex::new(Vec::new()));
    forward(child.stdout.take(), tail.clone());
    forward(child.stderr.take(), tail.clone());

    // Ready once the WebSocket port accepts connections.
    let deadline = tokio::time::Instant::now() + STARTUP_TIMEOUT;
    loop {
        if let Some(status) = child.try_wait().map_err(err)? {
            tokio::time::sleep(Duration::from_millis(100)).await; // let the output tasks catch up
            let tail = tail.lock().expect("tail lock").join("\n");
            return Err(format!("rtc-node exited ({status}):\n{tail}"));
        }
        if tokio::net::TcpStream::connect(&ws_listen).await.is_ok() {
            break;
        }
        if tokio::time::Instant::now() > deadline {
            return Err(format!("rtc-node didn't open {ws_listen} within {STARTUP_TIMEOUT:?}"));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    debug!("rtc-node up on {ws_listen}");
    Ok(Running { child, args: args.to_vec(), url: format!("ws://{ws_listen}/v3"), token, admin: format!("http://{ws_listen}") })
}

/// Starts the node, or returns the running one if it has the same settings. `origin` is the
/// webview's, which the node must accept.
#[tauri::command]
pub async fn rtc_node_start(
    app: AppHandle,
    state: tauri::State<'_, RtcNodeState>,
    settings: Libp2pSettings,
    origin: String,
) -> Result<NodeInfo, String> {
    // Same directory as the embedded node used: rtc-node reads the same identity.key and ledger.json.
    let state_dir = app.path().app_data_dir().map_err(err)?.join("libp2p");
    let args = node_args(&settings, &state_dir, &origin);
    let mut running = state.running.lock().await;
    if let Some(r) = running.as_mut()
        && r.args == args
        && r.child.try_wait().map_err(err)?.is_none()
    {
        return Ok(NodeInfo { url: r.url.clone(), token: r.token.clone(), warnings: vec![] });
    }
    if let Some(mut old) = running.take() {
        debug!("restarting rtc-node with new settings");
        let _ = old.child.kill().await;
    }
    let mut warnings = vec![];
    let bin = ensure_binary(&bin_dir(&app)?, &mut warnings).await?;
    let started = spawn(&bin, &args).await?;
    let info = NodeInfo { url: started.url.clone(), token: started.token.clone(), warnings };
    *running = Some(started);
    Ok(info)
}

#[tauri::command]
pub async fn rtc_node_stop(state: tauri::State<'_, RtcNodeState>) -> Result<(), String> {
    if let Some(mut r) = state.running.lock().await.take() {
        r.child.kill().await.map_err(err)?;
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    /// sha256 of the installed build; null if none is installed yet.
    installed: Option<String>,
    latest: String,
    /// When the latest build was published (ISO 8601).
    latest_built: String,
    available: bool,
}

/// Whether the nightly has a build we don't have.
#[tauri::command]
pub async fn rtc_node_check_update(app: AppHandle) -> Result<UpdateCheck, String> {
    if std::env::var_os(OVERRIDE_ENV).is_some() {
        return Err(format!("Spore runs the rtc-node {OVERRIDE_ENV} points at, so it doesn't update it"));
    }
    let name = asset_name()?;
    let latest = latest_asset(name).await?;
    let installed = installed(&bin_dir(&app)?, name);
    let available = installed.as_deref() != Some(latest.sha256.as_str());
    Ok(UpdateCheck { installed, latest: latest.sha256, latest_built: latest.built, available })
}

/// Installs the latest nightly and stops the running node; the webview then starts it again.
#[tauri::command]
pub async fn rtc_node_update(app: AppHandle, state: tauri::State<'_, RtcNodeState>) -> Result<(), String> {
    if std::env::var_os(OVERRIDE_ENV).is_some() {
        return Err(format!("Spore runs the rtc-node {OVERRIDE_ENV} points at, so it doesn't update it"));
    }
    let name = asset_name()?;
    let latest = latest_asset(name).await?;
    // Download while the old node keeps running, then swap: the node is down only briefly.
    let bytes = download(&latest.url, &latest.sha256).await?;
    let mut running = state.running.lock().await;
    if let Some(mut old) = running.take() {
        debug!("stopping rtc-node to update it");
        let _ = old.child.kill().await;
    }
    install(&bin_dir(&app)?, name, &bytes, &latest.sha256)
}

/// GETs `path` from the running node's admin API. It allows loopback requests without an Origin
/// header, so no admin token is needed. No proxy: a configured one couldn't reach our loopback.
async fn admin_get(state: &RtcNodeState, path: &str) -> Result<reqwest::Response, String> {
    let base = state.running.lock().await.as_ref().map(|r| r.admin.clone()).ok_or("rtc-node isn't running")?;
    let client = reqwest::Client::builder().no_proxy().build().map_err(err)?;
    client.get(format!("{base}{path}")).send().await.map_err(err)?.error_for_status().map_err(err)
}

/// The node's connection graph, rendered by the node as SVG.
#[tauri::command]
pub async fn rtc_node_graph_svg(state: tauri::State<'_, RtcNodeState>) -> Result<String, String> {
    admin_get(&state, "/admin/graph.svg").await?.text().await.map_err(err)
}

/// Opens the node's own admin web UI in the system browser. A page from the node's host passes
/// its origin check, and loopback needs no admin token.
#[tauri::command]
pub async fn rtc_node_open_admin(app: AppHandle, state: tauri::State<'_, RtcNodeState>) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let base = state.running.lock().await.as_ref().map(|r| r.admin.clone()).ok_or("rtc-node isn't running")?;
    app.opener().open_url(format!("{base}/"), None::<&str>).map_err(err)
}

#[derive(Deserialize)]
struct AdminInfo {
    addrs: Vec<String>,
}

/// The multiaddrs the node listens on and is reachable at.
#[tauri::command]
pub async fn rtc_node_addrs(state: tauri::State<'_, RtcNodeState>) -> Result<Vec<String>, String> {
    Ok(admin_get(&state, "/admin").await?.json::<AdminInfo>().await.map_err(err)?.addrs)
}

/// Our radio broadcast's Opus encoder, fed PCM from the webview.
struct Encoder {
    opus: opus::Encoder,
    pcm: Vec<i16>,
    /// Frames encoded so far, and the loudest sample since the last progress log.
    frames: u64,
    peak: i16,
}

#[tauri::command]
pub fn radio_encode_start(state: tauri::State<'_, RtcNodeState>) -> Result<(), String> {
    let mut opus = opus::Encoder::new(OPUS_RATE, opus::Channels::Stereo, opus::Application::Audio).map_err(err)?;
    opus.set_bitrate(opus::Bitrate::Bits(128_000)).map_err(err)?;
    *state.encoder.lock().expect("encoder lock") = Some(Encoder { opus, pcm: Vec::new(), frames: 0, peak: 0 });
    debug!("radio: broadcasting");
    Ok(())
}

/// Body: interleaved stereo i16 little-endian PCM at 48 kHz. Returns the Opus packets it
/// completed, each as `u16 BE length | packet`.
#[tauri::command]
pub fn radio_encode(state: tauri::State<'_, RtcNodeState>, request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("radio_encode expects a raw byte body".into());
    };
    let mut encoder = state.encoder.lock().expect("encoder lock");
    let encoder = encoder.as_mut().ok_or("not broadcasting")?;
    encoder.pcm.extend(bytes.as_chunks::<2>().0.iter().map(|b| i16::from_le_bytes(*b)));
    let frame_len = FRAME_SAMPLES * OPUS_CHANNELS;
    let mut out = Vec::new();
    let mut packet = [0u8; 4000];
    while encoder.pcm.len() >= frame_len {
        let frame: Vec<i16> = encoder.pcm.drain(..frame_len).collect();
        let len = encoder.opus.encode(&frame, &mut packet).map_err(err)?;
        out.extend_from_slice(&(len as u16).to_be_bytes());
        out.extend_from_slice(&packet[..len]);
        encoder.frames += 1;
        encoder.peak = encoder.peak.max(frame.iter().map(|s| s.saturating_abs()).max().unwrap_or(0));
        if encoder.frames == 1 || encoder.frames.is_multiple_of(RADIO_LOG_EVERY) {
            // A peak of 0 means the webview hands us silence (e.g. a tainted or suspended source).
            debug!("radio: encoded {} frames, peak level {}", encoder.frames, encoder.peak);
            encoder.peak = 0;
        }
    }
    Ok(Response::new(out))
}

#[tauri::command]
pub fn radio_encode_stop(state: tauri::State<'_, RtcNodeState>) {
    state.encoder.lock().expect("encoder lock").take();
    debug!("radio: broadcast stopped");
}

/// Body: one Opus packet. Returns interleaved stereo i16 little-endian PCM. Each tune-in starts a
/// fresh decoder (radio_decode_reset).
#[tauri::command]
pub fn radio_decode(state: tauri::State<'_, RtcNodeState>, request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(packet) = request.body() else {
        return Err("radio_decode expects a raw byte body".into());
    };
    let mut decoder = state.decoder.lock().expect("decoder lock");
    let decoder = match decoder.as_mut() {
        Some(d) => d,
        None => decoder.insert(opus::Decoder::new(OPUS_RATE, opus::Channels::Stereo).map_err(err)?),
    };
    let mut pcm = vec![0i16; FRAME_SAMPLES * OPUS_CHANNELS * 6]; // room for Opus' max 120 ms frame
    let n = decoder.decode(packet, &mut pcm, false).map_err(err)?;
    Ok(Response::new(pcm[..n * OPUS_CHANNELS].iter().flat_map(|s| s.to_le_bytes()).collect::<Vec<u8>>()))
}

#[tauri::command]
pub fn radio_decode_reset(state: tauri::State<'_, RtcNodeState>) {
    state.decoder.lock().expect("decoder lock").take();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_follow_settings() {
        let dir = Path::new("state");
        let settings = |onion_only| Libp2pSettings {
            relays: vec!["/ip4/1.2.3.4/udp/4001/quic-v1/p2p/12D3KooWa".into()],
            relay_for_others: true,
            onion_only,
        };
        let args = node_args(&settings(false), dir, "tauri://localhost");
        assert_eq!(
            args,
            ["--state-dir", "state", "--allow-origin", "tauri://localhost", "--auto-update", "false", "--bootstrap", "/ip4/1.2.3.4/udp/4001/quic-v1/p2p/12D3KooWa", "--is-relay"]
        );
        // Onion-only is the session's (protocol v2 and up); the node just doesn't relay then.
        assert_eq!(node_args(&settings(true), dir, "o")[6..], ["--bootstrap", "/ip4/1.2.3.4/udp/4001/quic-v1/p2p/12D3KooWa"]);
    }
}
