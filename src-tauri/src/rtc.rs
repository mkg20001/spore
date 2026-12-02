//! WebRTC implemented in Rust (webrtc-rs), for webviews that lack `RTCPeerConnection`
//! (WebKitGTK is built without WebRTC by default). `src/lib/rtc.ts` wraps these commands in an
//! `RTCPeerConnection`-shaped shim, so the P2P code is the same for both backends.
//!
//! Each peer gets one IPC channel to JS, carrying both JSON events and raw message frames.
//! Using a single channel keeps them ordered: a message can't overtake its channel's open event.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU16, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use bytes::BytesMut;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tokio::sync::{watch, Mutex};
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit};
use webrtc::peer_connection::{
    register_default_interceptors, MediaEngine, PeerConnection, PeerConnectionBuilder,
    PeerConnectionEventHandler, RTCConfigurationBuilder, RTCIceGatheringState, RTCIceServer,
    RTCPeerConnectionState, RTCSessionDescription, Registry, SettingEngineBuilder,
};
use rtc::ice::mdns::MulticastDnsMode;

/// Max bytes queued in a data channel before `send` waits; the JS shim's `bufferedAmount`
/// grows while Rust waits, which is what the upload loop already throttles on.
const SEND_BUFFER_LIMIT: usize = 1024 * 1024;
/// Same fallback as the JS side: offer whatever candidates exist after this long.
const ICE_GATHER_TIMEOUT: Duration = Duration::from_secs(4);

/// Raw frame to JS: [channel id: u16 BE][is_text: u8][payload].
fn message_frame(channel: u16, is_text: bool, payload: &[u8]) -> InvokeResponseBody {
    let mut frame = Vec::with_capacity(3 + payload.len());
    frame.extend_from_slice(&channel.to_be_bytes());
    frame.push(is_text as u8);
    frame.extend_from_slice(payload);
    InvokeResponseBody::Raw(frame)
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum RtcEvent {
    ConnectionState { state: String },
    /// The remote side opened a data channel.
    DataChannel { channel: u16, label: String },
    Open { channel: u16 },
    Close { channel: u16 },
}

/// State shared between a peer's command handlers and its webrtc-rs event handler.
struct Shared {
    to_js: Channel<InvokeResponseBody>,
    channels: Mutex<HashMap<u16, Arc<dyn DataChannel>>>,
    next_channel: AtomicU16,
    gathered: watch::Sender<bool>,
}

impl Shared {
    fn emit(&self, event: RtcEvent) {
        let json = serde_json::to_string(&event).expect("RtcEvent serializes");
        if let Err(e) = self.to_js.send(InvokeResponseBody::Json(json)) {
            eprintln!("[spore rtc] event to webview failed: {e}");
        }
    }

    /// Registers a channel and forwards its events to JS until it closes.
    async fn adopt_channel(self: &Arc<Self>, dc: Arc<dyn DataChannel>, announce_label: Option<String>) -> u16 {
        let id = self.next_channel.fetch_add(1, Ordering::Relaxed);
        self.channels.lock().await.insert(id, dc.clone());
        if let Some(label) = announce_label {
            self.emit(RtcEvent::DataChannel { channel: id, label });
        }
        let shared = self.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(event) = dc.poll().await {
                match event {
                    DataChannelEvent::OnOpen => shared.emit(RtcEvent::Open { channel: id }),
                    DataChannelEvent::OnMessage(msg) => {
                        if let Err(e) = shared.to_js.send(message_frame(id, msg.is_string, &msg.data)) {
                            eprintln!("[spore rtc] message to webview failed: {e}");
                        }
                    }
                    DataChannelEvent::OnClose => break,
                    _ => {}
                }
            }
            shared.channels.lock().await.remove(&id);
            shared.emit(RtcEvent::Close { channel: id });
        });
        id
    }
}

struct Handler(Arc<Shared>);

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.0.gathered.send(true);
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        self.0.emit(RtcEvent::ConnectionState { state: state.to_string() });
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        let label = dc.label().await.unwrap_or_default();
        self.0.adopt_channel(dc, Some(label)).await;
    }
}

struct Peer {
    pc: Arc<dyn PeerConnection>,
    shared: Arc<Shared>,
}

#[derive(Default)]
pub struct RtcState {
    peers: Mutex<HashMap<u32, Arc<Peer>>>,
    next_peer: AtomicU32,
}

impl RtcState {
    async fn peer(&self, id: u32) -> Result<Arc<Peer>, String> {
        self.peers.lock().await.get(&id).cloned().ok_or_else(|| format!("No such peer {id}"))
    }
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn rtc_new_peer(
    state: tauri::State<'_, RtcState>,
    ice_servers: Vec<String>,
    to_js: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let (gathered, _) = watch::channel(false);
    let shared = Arc::new(Shared {
        to_js,
        channels: Mutex::new(HashMap::new()),
        next_channel: AtomicU16::new(0),
        gathered,
    });

    // Default codecs (Opus among them) so the same peers can carry radio audio.
    let mut media_engine = MediaEngine::default();
    media_engine.register_default_codecs().map_err(err)?;
    let registry = register_default_interceptors(Registry::new(), &mut media_engine).map_err(err)?;

    let pc = PeerConnectionBuilder::new()
        .with_configuration(
            RTCConfigurationBuilder::new()
                .with_ice_servers(vec![RTCIceServer { urls: ice_servers, ..Default::default() }])
                .build(),
        )
        .with_media_engine(media_engine)
        .with_interceptor_registry(registry)
        // Chromium-based peers (incl. Windows' WebView2) hide LAN IPs behind random .local names;
        // resolve those so LAN peers can connect directly, without revealing our own IP.
        .with_setting_engine(
            SettingEngineBuilder::new()
                .with_multicast_dns_mode(MulticastDnsMode::QueryOnly)
                .with_multicast_dns_timeout(Some(Duration::from_secs(5)))
                .build(),
        )
        .with_handler(Arc::new(Handler(shared.clone())))
        .with_udp_addrs(vec!["0.0.0.0:0"])
        .with_data_channel_send_buffer_limit(SEND_BUFFER_LIMIT)
        .build()
        .await
        .map_err(err)?;

    let id = state.next_peer.fetch_add(1, Ordering::Relaxed);
    state.peers.lock().await.insert(id, Arc::new(Peer { pc: Arc::new(pc), shared }));
    Ok(id)
}

#[tauri::command]
pub async fn rtc_create_data_channel(
    state: tauri::State<'_, RtcState>,
    peer: u32,
    label: String,
    ordered: bool,
) -> Result<u16, String> {
    let peer = state.peer(peer).await?;
    let init = RTCDataChannelInit { ordered, ..Default::default() };
    let dc = peer.pc.create_data_channel(&label, Some(init)).await.map_err(err)?;
    Ok(peer.shared.adopt_channel(dc, None).await)
}

/// Applies `desc` locally and returns it once ICE gathering is done, with all candidates
/// inlined: the signalling exchanges exactly one offer and one answer (no trickle ICE).
async fn finish_local_description(peer: &Peer, desc: RTCSessionDescription) -> Result<RTCSessionDescription, String> {
    let mut gathered = peer.shared.gathered.subscribe();
    peer.pc.set_local_description(desc).await.map_err(err)?;
    let _ = tokio::time::timeout(ICE_GATHER_TIMEOUT, gathered.wait_for(|done| *done)).await;
    peer.pc.local_description().await.ok_or_else(|| "No local description".to_string())
}

#[tauri::command]
pub async fn rtc_create_offer(state: tauri::State<'_, RtcState>, peer: u32) -> Result<RTCSessionDescription, String> {
    let peer = state.peer(peer).await?;
    let offer = peer.pc.create_offer(None).await.map_err(err)?;
    finish_local_description(&peer, offer).await
}

#[tauri::command]
pub async fn rtc_create_answer(state: tauri::State<'_, RtcState>, peer: u32) -> Result<RTCSessionDescription, String> {
    let peer = state.peer(peer).await?;
    let answer = peer.pc.create_answer(None).await.map_err(err)?;
    finish_local_description(&peer, answer).await
}

#[tauri::command]
pub async fn rtc_set_remote_description(
    state: tauri::State<'_, RtcState>,
    peer: u32,
    desc: RTCSessionDescription,
) -> Result<(), String> {
    let peer = state.peer(peer).await?;
    peer.pc.set_remote_description(desc).await.map_err(err)
}

fn header<T: std::str::FromStr>(request: &Request<'_>, name: &str) -> Result<T, String> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| format!("Missing or invalid header {name}"))
}

/// Body: the raw message bytes. Headers: `peer`, `channel`, `text` ("1" for a text message).
/// Resolves once the message is queued; waits while the channel's send buffer is full.
#[tauri::command]
pub async fn rtc_send(state: tauri::State<'_, RtcState>, request: Request<'_>) -> Result<(), String> {
    let peer_id: u32 = header(&request, "peer")?;
    let channel: u16 = header(&request, "channel")?;
    let is_text = header::<u8>(&request, "text")? == 1;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("rtc_send expects a raw byte body".into());
    };
    send_message(&state, peer_id, channel, is_text, bytes).await
}

async fn send_message(state: &RtcState, peer_id: u32, channel: u16, is_text: bool, bytes: &[u8]) -> Result<(), String> {
    let peer = state.peer(peer_id).await?;
    let dc = peer
        .shared
        .channels
        .lock()
        .await
        .get(&channel)
        .cloned()
        .ok_or_else(|| format!("Data channel {channel} is closed"))?;
    if is_text {
        let text = std::str::from_utf8(bytes).map_err(err)?;
        dc.send_text(text).await.map_err(err)
    } else {
        dc.send(BytesMut::from(&bytes[..])).await.map_err(err)
    }
}

#[tauri::command]
pub async fn rtc_close_channel(state: tauri::State<'_, RtcState>, peer: u32, channel: u16) -> Result<(), String> {
    let peer = state.peer(peer).await?;
    let dc = peer.shared.channels.lock().await.get(&channel).cloned();
    match dc {
        Some(dc) => dc.close().await.map_err(err),
        None => Ok(()), // already closed
    }
}

#[tauri::command]
pub async fn rtc_close_peer(state: tauri::State<'_, RtcState>, peer: u32) -> Result<(), String> {
    let Some(peer) = state.peers.lock().await.remove(&peer) else {
        return Ok(()); // already closed
    };
    peer.pc.close().await.map_err(err)
}

#[cfg(test)]
mod tests {
    //! Two Rust peers in one process, driven through the same command functions the webview calls.
    use super::*;
    use tauri::Manager;
    use tokio::sync::mpsc;

    enum Got {
        Event(serde_json::Value),
        Frame(u16, bool, Vec<u8>),
    }

    fn js_channel() -> (Channel<InvokeResponseBody>, mpsc::UnboundedReceiver<Got>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let channel = Channel::new(move |body| {
            let got = match body {
                InvokeResponseBody::Json(json) => Got::Event(serde_json::from_str(&json).unwrap()),
                InvokeResponseBody::Raw(f) => Got::Frame(u16::from_be_bytes([f[0], f[1]]), f[2] == 1, f[3..].to_vec()),
            };
            let _ = tx.send(got);
            Ok(())
        });
        (channel, rx)
    }

    async fn next_event(rx: &mut mpsc::UnboundedReceiver<Got>, ty: &str) -> serde_json::Value {
        loop {
            match tokio::time::timeout(Duration::from_secs(15), rx.recv()).await.expect("timed out").expect("closed") {
                Got::Event(e) if e["type"] == ty => return e,
                _ => {}
            }
        }
    }

    async fn next_frame(rx: &mut mpsc::UnboundedReceiver<Got>) -> (u16, bool, Vec<u8>) {
        loop {
            match tokio::time::timeout(Duration::from_secs(15), rx.recv()).await.expect("timed out").expect("closed") {
                Got::Frame(c, t, d) => return (c, t, d),
                Got::Event(_) => {}
            }
        }
    }

    #[test]
    fn two_rust_peers_exchange_messages() {
        let app = tauri::test::mock_app();
        app.manage(RtcState::default());
        tauri::async_runtime::block_on(async {
            let state = app.state::<RtcState>();
            let stun = vec![]; // host candidates are enough on loopback
            let (a_js, mut a_rx) = js_channel();
            let (b_js, mut b_rx) = js_channel();
            let a = rtc_new_peer(state.clone(), stun.clone(), a_js).await.unwrap();
            let b = rtc_new_peer(state.clone(), stun, b_js).await.unwrap();

            let a_ch = rtc_create_data_channel(state.clone(), a, "spore-p2p".into(), true).await.unwrap();
            let offer = rtc_create_offer(state.clone(), a).await.unwrap();
            assert!(offer.sdp.contains("a=candidate"), "offer must carry gathered candidates (no trickle)");
            rtc_set_remote_description(state.clone(), b, offer).await.unwrap();
            let answer = rtc_create_answer(state.clone(), b).await.unwrap();
            rtc_set_remote_description(state.clone(), a, answer).await.unwrap();

            next_event(&mut a_rx, "open").await;
            let announced = next_event(&mut b_rx, "dataChannel").await;
            assert_eq!(announced["label"], "spore-p2p");
            let b_ch = announced["channel"].as_u64().unwrap() as u16;
            next_event(&mut b_rx, "open").await;

            // Text, then 64 binary chunks of 32 KB (the upload chunk size): must arrive whole and in order.
            send_message(&state, a, a_ch, true, b"{\"type\":\"request_file\"}").await.unwrap();
            for i in 0..64u8 {
                send_message(&state, a, a_ch, false, &vec![i; 32 * 1024]).await.unwrap();
            }
            assert_eq!(next_frame(&mut b_rx).await, (b_ch, true, b"{\"type\":\"request_file\"}".to_vec()));
            for i in 0..64u8 {
                let (ch, is_text, data) = next_frame(&mut b_rx).await;
                assert_eq!((ch, is_text, data.len()), (b_ch, false, 32 * 1024));
                assert!(data.iter().all(|&x| x == i), "chunk {i} out of order or corrupted");
            }

            // And the other direction.
            send_message(&state, b, b_ch, false, b"pong").await.unwrap();
            assert_eq!(next_frame(&mut a_rx).await, (a_ch, false, b"pong".to_vec()));

            // Closing a peer closes the channel on the other side.
            rtc_close_peer(state.clone(), a).await.unwrap();
            next_event(&mut b_rx, "close").await;
            assert!(send_message(&state, a, a_ch, true, b"x").await.is_err());
            rtc_close_peer(state.clone(), b).await.unwrap();
        });
    }
}

#[cfg(test)]
mod browser_interop {
    //! Rust peer ↔ real browser peer. Driven by scripts/test-rtc-interop.mjs, which runs this
    //! test and a headless Chrome and passes the offer/answer between them through files:
    //!   npm run test:rtc-interop
    use super::*;
    use std::path::PathBuf;
    use tauri::Manager;

    fn exchange_dir() -> PathBuf {
        PathBuf::from(std::env::var("SPORE_INTEROP_DIR").expect("run via scripts/test-rtc-interop.mjs"))
    }

    async fn wait_file(path: PathBuf) -> String {
        for _ in 0..600 {
            if let Ok(s) = std::fs::read_to_string(&path) {
                if !s.is_empty() {
                    return s;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("timed out waiting for {}", path.display());
    }

    #[test]
    #[ignore = "needs a browser; run via npm run test:rtc-interop"]
    fn interop_with_browser() {
        let rust_offers = std::env::var("SPORE_INTEROP_ROLE").as_deref() == Ok("offer");
        let dir = exchange_dir();
        let app = tauri::test::mock_app();
        app.manage(RtcState::default());
        tauri::async_runtime::block_on(async {
            let state = app.state::<RtcState>();
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let to_js = Channel::new(move |body| {
                let _ = tx.send(body);
                Ok(())
            });
            let peer = rtc_new_peer(state.clone(), vec![], to_js).await.unwrap();

            let channel = if rust_offers {
                let ch = rtc_create_data_channel(state.clone(), peer, "spore-p2p".into(), true).await.unwrap();
                let offer = rtc_create_offer(state.clone(), peer).await.unwrap();
                std::fs::write(dir.join("offer.json"), serde_json::to_string(&offer).unwrap()).unwrap();
                let answer = serde_json::from_str(&wait_file(dir.join("answer.json")).await).unwrap();
                rtc_set_remote_description(state.clone(), peer, answer).await.unwrap();
                Some(ch)
            } else {
                let offer = serde_json::from_str(&wait_file(dir.join("offer.json")).await).unwrap();
                rtc_set_remote_description(state.clone(), peer, offer).await.unwrap();
                let answer = rtc_create_answer(state.clone(), peer).await.unwrap();
                std::fs::write(dir.join("answer.json"), serde_json::to_string(&answer).unwrap()).unwrap();
                None
            };

            // Wait for the channel (ours, or announced by the browser) to open.
            let mut channel = channel;
            loop {
                let body = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("no open event").unwrap();
                if let InvokeResponseBody::Json(json) = body {
                    let ev: serde_json::Value = serde_json::from_str(&json).unwrap();
                    if ev["type"] == "dataChannel" {
                        channel = Some(ev["channel"].as_u64().unwrap() as u16);
                    }
                    if ev["type"] == "open" {
                        break;
                    }
                }
            }
            let channel = channel.unwrap();

            // 1 MiB in 32 KB chunks, then a text marker; the browser replies with what it counted.
            for i in 0..32u8 {
                send_message(&state, peer, channel, false, &vec![i; 32 * 1024]).await.unwrap();
            }
            send_message(&state, peer, channel, true, b"done").await.unwrap();
            loop {
                let body = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("no reply").unwrap();
                if let InvokeResponseBody::Raw(f) = body {
                    assert_eq!(f[2], 1, "reply should be text");
                    assert_eq!(std::str::from_utf8(&f[3..]).unwrap(), "ok:1048576:in-order");
                    break;
                }
            }
            rtc_close_peer(state.clone(), peer).await.unwrap();
        });
    }
}
