//! libp2p mode (opt-in backend): P2P transfers and Spore Radio over libp2p-rtc instead of WebRTC.
//! `src/lib/libp2p.ts` drives it. One node per app; its channels get small ids, and messages reach
//! JS as raw frames in rtc.rs' format, with radio audio as PCM frames on AUDIO_FRAME_CHANNEL.
//!
//! Spore's protocol mixes text (JSON) and binary messages on one channel, which libp2p-rtc's
//! channels don't distinguish, so each message carries a leading type byte: 1 text, 0 binary.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use libp2p_rtc::metering::Ledger;
use libp2p_rtc::{Channel, ChannelReader, ChannelWriter, Config, Event, Keypair, Multiaddr, Node, OnionConfig, PeerId, RelayLimits};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel as JsChannel, InvokeBody, InvokeResponseBody, Request};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;

use crate::rtc::{header, message_frame, AUDIO_FRAME_CHANNEL, FRAME_SAMPLES, OPUS_CHANNELS, OPUS_RATE};

/// Channel label for radio audio; these channels never reach JS as data channels.
const RADIO_LABEL: &str = "spore-radio";
/// Frames buffered per radio listener before we drop audio for a listener that can't keep up.
const RADIO_QUEUE: usize = 50; // 1 s of 20 ms frames
const RESERVE_TIMEOUT: Duration = Duration::from_secs(20);
const LEDGER_SAVE_INTERVAL: Duration = Duration::from_secs(60);
const ONION_PORT: u16 = 4001;

macro_rules! debug {
    ($($arg:tt)*) => { eprintln!("[spore libp2p] {}", format_args!($($arg)*)) };
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Libp2pSettings {
    /// Relay multiaddrs (ending in /p2p/<id>) to reserve a slot on, so peers behind NAT can reach us.
    relays: Vec<String>,
    /// Relay (metered) for other peers when we're publicly reachable.
    relay_for_others: bool,
    /// Host an onion service and dial onion addresses as the last resort.
    tor_fallback: bool,
    /// Tor only: no clearnet transports, so peers and the directory never learn our IP.
    onion_only: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Libp2pInfo {
    peer_id: String,
    /// What to publish in the libp2p directory: listen, relay-circuit and onion addresses.
    addrs: Vec<String>,
    /// Non-fatal problems, e.g. a relay that refused a reservation.
    warnings: Vec<String>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ToJs {
    /// A remote peer opened a data channel.
    Channel { channel: u16, peer: String, label: String },
    Close { channel: u16 },
    Connected { peer: String, relayed: bool, addr: String },
    Disconnected { peer: String },
    HolePunched { peer: String },
    /// Radio we listen to ended (the broadcaster stopped or the connection dropped).
    RadioEnded,
}

/// A channel's sending half; `None` once closed. The lock serializes sends on the channel.
type Writer = Arc<Mutex<Option<ChannelWriter>>>;

/// The parts of a running node that tasks and commands share.
#[derive(Clone)]
struct Shared {
    node: Node,
    to_js: JsChannel<InvokeResponseBody>,
    writers: Arc<StdMutex<HashMap<u16, Writer>>>,
    next_channel: Arc<AtomicU16>,
    broadcast: Arc<StdMutex<Option<Broadcast>>>,
}

impl Shared {
    fn emit(&self, event: ToJs) {
        let json = serde_json::to_string(&event).expect("ToJs serializes");
        if let Err(e) = self.to_js.send(InvokeResponseBody::Json(json)) {
            eprintln!("[spore libp2p] event to webview failed: {e}");
        }
    }

    /// Registers a data channel and forwards its messages to JS until it closes.
    fn adopt(&self, channel: Channel) -> u16 {
        let id = loop {
            let id = self.next_channel.fetch_add(1, Ordering::Relaxed);
            if id != AUDIO_FRAME_CHANNEL {
                break id;
            }
        };
        let (peer, label) = (channel.peer(), channel.label().to_owned());
        debug!("channel {id}: {label:?} with {peer}");
        let (mut reader, writer) = channel.split();
        self.writers.lock().expect("writers lock").insert(id, Arc::new(Mutex::new(Some(writer))));
        let shared = self.clone();
        tokio::spawn(async move {
            let mut received = 0usize;
            loop {
                match reader.recv().await {
                    Ok(Some(message)) if !message.is_empty() => {
                        received += message.len();
                        let frame = message_frame(id, message[0] == 1, &message[1..]);
                        if let Err(e) = shared.to_js.send(frame) {
                            eprintln!("[spore libp2p] message to webview failed: {e}");
                        }
                    }
                    Ok(Some(_)) => eprintln!("[spore libp2p] dropping message without a type byte on channel {id}"),
                    Ok(None) => break,
                    Err(e) => {
                        eprintln!("[spore libp2p] channel {id} failed: {e}");
                        break;
                    }
                }
            }
            debug!("channel {id}: closed after receiving {received} bytes");
            shared.writers.lock().expect("writers lock").remove(&id);
            shared.emit(ToJs::Close { channel: id });
        });
        id
    }

    fn writer(&self, channel: u16) -> Result<Writer, String> {
        self.writers
            .lock()
            .expect("writers lock")
            .get(&channel)
            .cloned()
            .ok_or_else(|| format!("Channel {channel} is closed"))
    }
}

/// Our radio broadcast: PCM from the webview, Opus-encoded once, queued to every listener.
struct Broadcast {
    encoder: opus::Encoder,
    pcm: Vec<i16>,
    listeners: Vec<mpsc::Sender<Vec<u8>>>,
    /// Frames encoded so far, and the loudest sample since the last progress log.
    frames: u64,
    peak: i16,
}

/// Progress logs every this many 20 ms frames (5 s).
const RADIO_LOG_EVERY: u64 = 250;

impl Broadcast {
    fn push(&mut self, samples: impl Iterator<Item = i16>) -> Result<(), String> {
        self.pcm.extend(samples);
        let frame_len = FRAME_SAMPLES * OPUS_CHANNELS;
        let mut packet = [0u8; 4000];
        while self.pcm.len() >= frame_len {
            let frame: Vec<i16> = self.pcm.drain(..frame_len).collect();
            let len = self.encoder.encode(&frame, &mut packet).map_err(|e| e.to_string())?;
            self.frames += 1;
            self.peak = self.peak.max(frame.iter().map(|s| s.saturating_abs()).max().unwrap_or(0));
            if self.frames == 1 || self.frames.is_multiple_of(RADIO_LOG_EVERY) {
                // A peak of 0 means the webview hands us silence (e.g. a tainted or suspended source).
                debug!("radio: encoded {} frames, {} listening, peak level {}", self.frames, self.listeners.len(), self.peak);
                self.peak = 0;
            }
            // A full queue means the listener can't keep up: drop this frame for them (live audio).
            self.listeners.retain(|tx| match tx.try_send(packet[..len].to_vec()) {
                Ok(()) => true,
                Err(mpsc::error::TrySendError::Full(_)) => {
                    debug!("radio: listener can't keep up, dropping a frame for them");
                    true
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    debug!("radio: listener gone");
                    false
                }
            });
        }
        Ok(())
    }
}

/// Sends queued Opus frames to one listener; ends when they disconnect or the broadcast stops.
fn add_radio_listener(shared: &Shared, channel: Channel) {
    let peer = channel.peer();
    let (mut reader, mut writer): (ChannelReader, ChannelWriter) = channel.split();
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(RADIO_QUEUE);
    match shared.broadcast.lock().expect("broadcast lock").as_mut() {
        Some(broadcast) => {
            broadcast.listeners.push(tx);
            debug!("radio: {peer} tuned in ({} listening)", broadcast.listeners.len());
        }
        None => {
            debug!("radio: {peer} tried to tune in, but we're not broadcasting");
            return; // dropping the channel closes it
        }
    }
    tokio::spawn(async move {
        loop {
            tokio::select! {
                frame = rx.recv() => match frame {
                    Some(frame) => {
                        if writer.send(&frame).await.is_err() {
                            break;
                        }
                    }
                    None => break, // broadcast stopped
                },
                // Listeners don't send; this resolves when they close the channel.
                closed = reader.recv() => if !matches!(closed, Ok(Some(_))) { break },
            }
        }
        let _ = writer.close().await;
        debug!("radio: stopped sending to {peer}");
    });
}

struct Running {
    shared: Shared,
    tasks: Vec<JoinHandle<()>>,
    listening: Option<JoinHandle<()>>,
    ledger_path: PathBuf,
}

impl Running {
    fn save_ledger(&self) {
        save_ledger(&self.ledger_path, &self.shared.node);
    }
}

fn save_ledger(path: &PathBuf, node: &Node) {
    match serde_json::to_vec(&node.ledger()) {
        Ok(json) => {
            if let Err(e) = std::fs::write(path, json) {
                eprintln!("[spore libp2p] saving the relay ledger failed: {e}");
            }
        }
        Err(e) => eprintln!("[spore libp2p] serializing the relay ledger failed: {e}"),
    }
}

#[derive(Default)]
pub struct Libp2pState {
    running: Mutex<Option<Running>>,
}

impl Libp2pState {
    async fn shared(&self) -> Result<Shared, String> {
        self.running
            .lock()
            .await
            .as_ref()
            .map(|r| r.shared.clone())
            .ok_or_else(|| "libp2p mode isn't running".to_string())
    }
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn parse_addrs(addrs: &[String]) -> Result<Vec<Multiaddr>, String> {
    addrs.iter().map(|a| a.parse().map_err(|e| format!("bad address {a}: {e}"))).collect()
}

/// The identity key, kept across runs so our PeerId (and onion address) stay stable.
fn load_or_create_keypair(path: &PathBuf) -> Result<Keypair, String> {
    match std::fs::read(path) {
        Ok(bytes) => Keypair::from_protobuf_encoding(&bytes).map_err(|e| format!("reading {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let keypair = Keypair::generate_ed25519();
            std::fs::write(path, keypair.to_protobuf_encoding().map_err(err)?).map_err(err)?;
            Ok(keypair)
        }
        Err(e) => Err(format!("reading {}: {e}", path.display())),
    }
}

fn load_ledger(path: &PathBuf) -> Ledger {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            eprintln!("[spore libp2p] relay ledger at {} is unreadable ({e}); starting a new one", path.display());
            Ledger::default()
        }),
        Err(_) => Ledger::default(), // first run
    }
}

#[tauri::command]
pub async fn libp2p_start(
    app: AppHandle,
    state: tauri::State<'_, Libp2pState>,
    settings: Libp2pSettings,
    to_js: JsChannel<InvokeResponseBody>,
) -> Result<Libp2pInfo, String> {
    stop(&state).await;
    let data_dir = app.path().app_data_dir().map_err(err)?.join("libp2p");
    let cache_dir = app.path().app_cache_dir().map_err(err)?.join("libp2p");
    let (running, info) = start_node(settings, data_dir, cache_dir, to_js).await?;
    *state.running.lock().await = Some(running);
    Ok(info)
}

async fn start_node(
    settings: Libp2pSettings,
    data_dir: PathBuf,
    cache_dir: PathBuf,
    to_js: JsChannel<InvokeResponseBody>,
) -> Result<(Running, Libp2pInfo), String> {
    std::fs::create_dir_all(&data_dir).map_err(err)?;
    debug!("starting: {settings:?}, data in {}", data_dir.display());
    let keypair = load_or_create_keypair(&data_dir.join("identity.key"))?;
    let ledger_path = data_dir.join("ledger.json");

    let onion = OnionConfig {
        state_dir: data_dir.join("tor"),
        cache_dir: cache_dir.join("tor"),
        nickname: "spore".into(),
        port: ONION_PORT,
        config_file: None,
    };
    let mut config = if settings.onion_only {
        Config::onion_only(keypair, onion)
    } else {
        let mut config = Config::new(keypair);
        config.onion = settings.tor_fallback.then_some(onion);
        config.relay = settings.relay_for_others.then(RelayLimits::default);
        config
    };
    config.ledger = load_ledger(&ledger_path);

    let started = std::time::Instant::now();
    let (node, mut events, mut incoming) = Node::start(config).await.map_err(err)?;
    debug!("node {} up in {:?}", node.peer_id(), started.elapsed());
    let shared = Shared {
        node: node.clone(),
        to_js,
        writers: Arc::default(),
        next_channel: Arc::new(AtomicU16::new(0)),
        broadcast: Arc::default(),
    };

    let mut warnings = Vec::new();
    if !settings.onion_only {
        for relay in &settings.relays {
            let result = match relay.parse::<Multiaddr>() {
                Ok(addr) => tokio::time::timeout(RESERVE_TIMEOUT, node.reserve(addr))
                    .await
                    .map_err(|_| "timed out".to_string())
                    .and_then(|r| r.map_err(err)),
                Err(e) => Err(e.to_string()),
            };
            match result {
                Ok(circuit) => debug!("reserved a slot on relay: {circuit}"),
                Err(e) => {
                    debug!("relay {relay} refused a reservation: {e}");
                    warnings.push(format!("relay {relay}: {e}"));
                }
            }
        }
    }
    let addrs = node
        .listen_addrs()
        .await
        .map_err(err)?
        .into_iter()
        .filter(|a| !is_loopback(a))
        .map(|a| a.to_string())
        .collect::<Vec<_>>();
    debug!("publishing {} address(es): {addrs:?}", addrs.len());

    let tasks = vec![
        tokio::spawn({
            let shared = shared.clone();
            async move {
                // AutoNAT re-probes every few seconds; only log when an address' reachability changes.
                let mut reachability: HashMap<Multiaddr, bool> = HashMap::new();
                while let Some(event) = events.recv().await {
                    match &event {
                        Event::Reachability { addr, reachable } => {
                            if reachability.insert(addr.clone(), *reachable) != Some(*reachable) {
                                debug!("{addr} is {}reachable from outside", if *reachable { "" } else { "not " });
                            }
                        }
                        other => debug!("{other:?}"),
                    }
                    let event = match event {
                        Event::Connected { peer, relayed, addr } => {
                            ToJs::Connected { peer: peer.to_string(), relayed, addr: addr.to_string() }
                        }
                        Event::Disconnected { peer } => ToJs::Disconnected { peer: peer.to_string() },
                        Event::HolePunched { peer } => ToJs::HolePunched { peer: peer.to_string() },
                        _ => continue,
                    };
                    shared.emit(event);
                }
            }
        }),
        tokio::spawn({
            let shared = shared.clone();
            async move {
                while let Some(channel) = incoming.next().await {
                    if channel.label() == RADIO_LABEL {
                        add_radio_listener(&shared, channel);
                    } else {
                        let (peer, label) = (channel.peer().to_string(), channel.label().to_owned());
                        let id = shared.adopt(channel);
                        shared.emit(ToJs::Channel { channel: id, peer, label });
                    }
                }
            }
        }),
        tokio::spawn({
            let (node, path) = (node.clone(), ledger_path.clone());
            async move {
                let mut every = tokio::time::interval(LEDGER_SAVE_INTERVAL);
                every.tick().await;
                loop {
                    every.tick().await;
                    save_ledger(&path, &node);
                }
            }
        }),
    ];

    let info = Libp2pInfo { peer_id: node.peer_id().to_string(), addrs, warnings };
    Ok((Running { shared, tasks, listening: None, ledger_path }, info))
}

fn is_loopback(addr: &Multiaddr) -> bool {
    let addr = addr.to_string();
    addr.starts_with("/ip4/127.") || addr.starts_with("/ip6/::1/")
}

async fn stop(state: &Libp2pState) {
    if let Some(running) = state.running.lock().await.take() {
        debug!("stopping node {}", running.shared.node.peer_id());
        running.save_ledger();
        for task in running.tasks.into_iter().chain(running.listening) {
            task.abort();
        }
        // Dropping the last Node handle shuts the node down.
    }
}

#[tauri::command]
pub async fn libp2p_stop(state: tauri::State<'_, Libp2pState>) -> Result<(), String> {
    stop(&state).await;
    Ok(())
}

#[derive(Serialize)]
pub struct Libp2pStatus {
    #[serde(flatten)]
    status: libp2p_rtc::Status,
    /// Credit balance per peer we have an account with (mostly relays): positive if it has given
    /// us more (relayed for us, or bought credit) than we gave it.
    balances: HashMap<PeerId, i128>,
}

/// Open connections, relay reservations, channel traffic and relay credit, for the network view.
#[tauri::command]
pub async fn libp2p_status(state: tauri::State<'_, Libp2pState>) -> Result<Libp2pStatus, String> {
    let shared = state.shared().await?;
    let status = shared.node.status().await.map_err(err)?;
    let ledger = shared.node.ledger();
    let balances = ledger.accounts.keys().map(|peer| (*peer, ledger.balance(peer))).collect();
    Ok(Libp2pStatus { status, balances })
}

#[tauri::command]
pub async fn libp2p_dial(state: tauri::State<'_, Libp2pState>, peer: String, addrs: Vec<String>) -> Result<(), String> {
    let shared = state.shared().await?;
    let peer: PeerId = peer.parse().map_err(err)?;
    debug!("dialling {peer} at {addrs:?}");
    let started = std::time::Instant::now();
    let result = shared.node.dial(peer, parse_addrs(&addrs)?).await.map_err(err);
    match &result {
        Ok(()) => debug!("connected to {peer} in {:?}", started.elapsed()),
        Err(e) => debug!("dialling {peer} failed after {:?}: {e}", started.elapsed()),
    }
    result
}

#[tauri::command]
pub async fn libp2p_open_channel(state: tauri::State<'_, Libp2pState>, peer: String, label: String) -> Result<u16, String> {
    let shared = state.shared().await?;
    let peer: PeerId = peer.parse().map_err(err)?;
    let channel = shared.node.open_channel(peer, &label).await.map_err(|e| {
        debug!("opening channel {label:?} to {peer} failed: {e}");
        err(e)
    })?;
    Ok(shared.adopt(channel))
}

/// Body: the raw message bytes. Headers: `channel`, `text` ("1" for a text message).
/// Resolves once sent; waits while the peer's receive window is full.
#[tauri::command]
pub async fn libp2p_send(state: tauri::State<'_, Libp2pState>, request: Request<'_>) -> Result<(), String> {
    let channel: u16 = header(&request, "channel")?;
    let is_text = header::<u8>(&request, "text")? == 1;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("libp2p_send expects a raw byte body".into());
    };
    let mut message = Vec::with_capacity(1 + bytes.len());
    message.push(is_text as u8);
    message.extend_from_slice(bytes);
    let writer = state.shared().await?.writer(channel)?;
    let mut writer = writer.lock().await;
    let writer = writer.as_mut().ok_or_else(|| format!("Channel {channel} is closed"))?;
    writer.send(&message).await.map_err(err)
}

#[tauri::command]
pub async fn libp2p_close_channel(state: tauri::State<'_, Libp2pState>, channel: u16) -> Result<(), String> {
    let shared = state.shared().await?;
    let writer = shared.writers.lock().expect("writers lock").get(&channel).cloned();
    // Waits for a send in progress. The reader task sees the peer's close and reports it to JS.
    let writer = match writer {
        Some(writer) => writer.lock().await.take(),
        None => None, // already closed
    };
    if let Some(writer) = writer {
        writer.close().await.map_err(err)?;
    }
    Ok(())
}

/// Starts broadcasting: listeners dial us and open a `spore-radio` channel.
#[tauri::command]
pub async fn libp2p_radio_start(state: tauri::State<'_, Libp2pState>) -> Result<(), String> {
    let shared = state.shared().await?;
    let mut encoder = opus::Encoder::new(OPUS_RATE, opus::Channels::Stereo, opus::Application::Audio).map_err(err)?;
    encoder.set_bitrate(opus::Bitrate::Bits(128_000)).map_err(err)?;
    *shared.broadcast.lock().expect("broadcast lock") = Some(Broadcast { encoder, pcm: Vec::new(), listeners: Vec::new(), frames: 0, peak: 0 });
    debug!("radio: broadcasting");
    Ok(())
}

/// Body: interleaved stereo i16 little-endian PCM at 48 kHz.
#[tauri::command]
pub async fn libp2p_radio_push(state: tauri::State<'_, Libp2pState>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("libp2p_radio_push expects a raw byte body".into());
    };
    let shared = state.shared().await?;
    let mut broadcast = shared.broadcast.lock().expect("broadcast lock");
    let broadcast = broadcast.as_mut().ok_or("not broadcasting")?;
    broadcast.push(bytes.as_chunks::<2>().0.iter().map(|b| i16::from_le_bytes(*b)))
}

#[tauri::command]
pub async fn libp2p_radio_stop(state: tauri::State<'_, Libp2pState>) -> Result<(), String> {
    // Dropping the broadcast drops every listener queue, which ends their sender tasks.
    state.shared().await?.broadcast.lock().expect("broadcast lock").take();
    debug!("radio: broadcast stopped");
    Ok(())
}

/// Tunes in to a broadcaster: decoded PCM arrives as frames on AUDIO_FRAME_CHANNEL.
#[tauri::command]
pub async fn libp2p_radio_listen(state: tauri::State<'_, Libp2pState>, peer: String, addrs: Vec<String>) -> Result<(), String> {
    let shared = state.shared().await?;
    let peer: PeerId = peer.parse().map_err(err)?;
    debug!("radio: tuning in to {peer} at {addrs:?}");
    shared.node.dial(peer, parse_addrs(&addrs)?).await.map_err(|e| {
        debug!("radio: dialling {peer} failed: {e}");
        err(e)
    })?;
    let channel = shared.node.open_channel(peer, RADIO_LABEL).await.map_err(err)?;
    let mut decoder = opus::Decoder::new(OPUS_RATE, opus::Channels::Stereo).map_err(err)?;
    let task = tokio::spawn(async move {
        let (mut reader, _writer) = channel.split(); // keep the writer: dropping it closes our side
        let mut pcm = vec![0i16; FRAME_SAMPLES * OPUS_CHANNELS * 6]; // room for Opus' max 120 ms frame
        let mut packets = 0u64;
        while let Ok(Some(packet)) = reader.recv().await {
            packets += 1;
            if packets == 1 || packets.is_multiple_of(RADIO_LOG_EVERY) {
                debug!("radio: received {packets} packets from {peer}");
            }
            match decoder.decode(&packet, &mut pcm, false) {
                Ok(n) => {
                    let bytes: Vec<u8> = pcm[..n * OPUS_CHANNELS].iter().flat_map(|s| s.to_le_bytes()).collect();
                    if let Err(e) = shared.to_js.send(message_frame(AUDIO_FRAME_CHANNEL, false, &bytes)) {
                        eprintln!("[spore libp2p] radio audio to webview failed: {e}");
                    }
                }
                Err(e) => eprintln!("[spore libp2p] dropping undecodable radio packet: {e}"),
            }
        }
        debug!("radio: {peer}'s broadcast ended after {packets} packets");
        shared.emit(ToJs::RadioEnded);
    });
    if let Some(previous) = state.running.lock().await.as_mut().and_then(|r| r.listening.replace(task)) {
        previous.abort();
    }
    Ok(())
}

#[tauri::command]
pub async fn libp2p_radio_leave(state: tauri::State<'_, Libp2pState>) -> Result<(), String> {
    if let Some(task) = state.running.lock().await.as_mut().and_then(|r| r.listening.take()) {
        task.abort();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    //! Two nodes in one process: channel framing (type byte, ids) and radio end to end.
    use super::*;

    enum Got {
        Event(serde_json::Value),
        Frame(u16, bool, Vec<u8>),
    }

    fn js_channel() -> (JsChannel<InvokeResponseBody>, mpsc::UnboundedReceiver<Got>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let channel = JsChannel::new(move |body| {
            let got = match body {
                InvokeResponseBody::Json(json) => Got::Event(serde_json::from_str(&json).unwrap()),
                InvokeResponseBody::Raw(f) => Got::Frame(u16::from_be_bytes([f[0], f[1]]), f[2] == 1, f[3..].to_vec()),
            };
            let _ = tx.send(got);
            Ok(())
        });
        (channel, rx)
    }

    async fn next<T>(rx: &mut mpsc::UnboundedReceiver<Got>, mut pick: impl FnMut(Got) -> Option<T>) -> T {
        loop {
            let got = tokio::time::timeout(Duration::from_secs(15), rx.recv()).await.expect("timed out").expect("closed");
            if let Some(found) = pick(got) {
                return found;
            }
        }
    }

    async fn node(name: &str) -> (Running, mpsc::UnboundedReceiver<Got>) {
        let dir = std::env::temp_dir().join(format!("spore-libp2p-test-{}-{name}", std::process::id()));
        let settings = Libp2pSettings { relays: vec![], relay_for_others: false, tor_fallback: false, onion_only: false };
        let (to_js, rx) = js_channel();
        let (running, _) = start_node(settings, dir.join("data"), dir.join("cache"), to_js).await.unwrap();
        (running, rx)
    }

    #[test]
    fn channels_keep_text_and_binary_apart_and_radio_plays() {
        tauri::async_runtime::block_on(async {
            let (a, _a_js) = node("a").await;
            let (b, mut b_js) = node("b").await;
            let (a, b) = (a.shared.clone(), b.shared.clone());
            let b_addrs = b.node.listen_addrs().await.unwrap(); // loopback is fine here
            a.node.dial(b.node.peer_id(), b_addrs.clone()).await.unwrap();

            // A opens a channel; B learns of it with A's PeerId and the label.
            let a_ch = a.adopt(a.node.open_channel(b.node.peer_id(), "spore-p2p:alice").await.unwrap());
            let b_ch = next(&mut b_js, |g| match g {
                Got::Event(e) if e["type"] == "channel" => {
                    assert_eq!(e["label"], "spore-p2p:alice");
                    assert_eq!(e["peer"], a.node.peer_id().to_string());
                    Some(e["channel"].as_u64().unwrap() as u16)
                }
                _ => None,
            })
            .await;

            // What libp2p_send does: a leading type byte, stripped again on the other side.
            for (is_text, payload) in [(true, &b"{\"type\":\"request_file\"}"[..]), (false, &[0u8, 1, 2, 255][..])] {
                let mut message = vec![is_text as u8];
                message.extend_from_slice(payload);
                a.writer(a_ch).unwrap().lock().await.as_mut().unwrap().send(&message).await.unwrap();
                let (channel, text, data) = next(&mut b_js, |g| match g {
                    Got::Frame(c, t, d) => Some((c, t, d)),
                    _ => None,
                })
                .await;
                assert_eq!((channel, text, data.as_slice()), (b_ch, is_text, payload));
            }

            // Radio: B broadcasts a 440 Hz tone, A tunes in and gets decoded PCM.
            *b.broadcast.lock().unwrap() = Some(Broadcast {
                encoder: opus::Encoder::new(OPUS_RATE, opus::Channels::Stereo, opus::Application::Audio).unwrap(),
                pcm: Vec::new(),
                listeners: Vec::new(),
                frames: 0,
                peak: 0,
            });
            let radio = a.node.open_channel(b.node.peer_id(), RADIO_LABEL).await.unwrap();
            let (mut reader, _writer) = radio.split();
            // Wait until B has registered us as a listener, then push 200 ms of audio.
            while b.broadcast.lock().unwrap().as_ref().unwrap().listeners.is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let tone = (0..OPUS_RATE as usize / 5).flat_map(|i| {
                let v = ((i as f32 * 440.0 * std::f32::consts::TAU / OPUS_RATE as f32).sin() * 8000.0) as i16;
                [v, v]
            });
            b.broadcast.lock().unwrap().as_mut().unwrap().push(tone).unwrap();
            let mut decoder = opus::Decoder::new(OPUS_RATE, opus::Channels::Stereo).unwrap();
            let mut pcm = vec![0i16; FRAME_SAMPLES * OPUS_CHANNELS];
            let mut loud = 0;
            for _ in 0..10 {
                let packet = tokio::time::timeout(Duration::from_secs(5), reader.recv()).await.unwrap().unwrap().unwrap();
                let n = decoder.decode(&packet, &mut pcm, false).unwrap();
                assert_eq!(n, FRAME_SAMPLES);
                loud += pcm.iter().filter(|s| s.abs() > 1000).count();
            }
            assert!(loud > 1000, "decoded audio should carry the tone");
        });
    }
}
