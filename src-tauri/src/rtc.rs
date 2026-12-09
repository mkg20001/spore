//! WebRTC implemented in Rust (webrtc-rs), for webviews that lack `RTCPeerConnection`
//! (WebKitGTK is built without WebRTC by default). `src/lib/rtc.ts` wraps these commands in an
//! `RTCPeerConnection`-shaped shim, so the P2P code is the same for both backends.
//!
//! Each peer gets one IPC channel to JS, carrying both JSON events and raw message frames.
//! Using a single channel keeps them ordered: a message can't overtake its channel's open event.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU16, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::BytesMut;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tokio::sync::{watch, Mutex};
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit};
use webrtc::peer_connection::{
    register_default_interceptors, MediaEngine, PeerConnection, PeerConnectionBuilder,
    PeerConnectionEventHandler, RTCConfigurationBuilder, RTCIceConnectionState, RTCIceGatheringState,
    RTCIceServer, RTCPeerConnectionIceErrorEvent, RTCPeerConnectionIceEvent, RTCPeerConnectionState,
    RTCSessionDescription, RTCSignalingState, Registry, SettingEngineBuilder,
};
use rtc::ice::mdns::MulticastDnsMode;
use rtc::media::Sample;
use rtc::media_stream::MediaStreamTrack;
use rtc::peer_connection::configuration::media_engine::MIME_TYPE_OPUS;
use rtc::rtp_transceiver::rtp_sender::{RTCRtpCodec, RTCRtpCodingParameters, RTCRtpEncodingParameters, RtpCodecKind};
use rtc::rtp_transceiver::PayloadType;
use webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample;
use webrtc::media_stream::track_local::TrackLocal;
use webrtc::media_stream::track_remote::{TrackRemote, TrackRemoteEvent};
use webrtc::rtp_transceiver::RtpSender;

/// Max bytes queued in a data channel before `send` waits; the JS shim's `bufferedAmount`
/// grows while Rust waits, which is what the upload loop already throttles on.
const SEND_BUFFER_LIMIT: usize = 1024 * 1024;
/// Same fallback as the JS side: offer whatever candidates exist after this long.
const ICE_GATHER_TIMEOUT: Duration = Duration::from_secs(4);

/// Radio audio (decoded PCM) travels in the same frame format under this reserved channel id.
pub(crate) const AUDIO_FRAME_CHANNEL: u16 = u16::MAX;
/// Opus at 48 kHz stereo, 20 ms frames: what browsers send and expect.
pub(crate) const OPUS_RATE: u32 = 48_000;
pub(crate) const OPUS_CHANNELS: usize = 2;
pub(crate) const FRAME_SAMPLES: usize = 960; // per channel, 20 ms
const FRAME_DURATION: Duration = Duration::from_millis(20);
/// Gaps longer than this many lost packets aren't concealed; playback just resumes.
const MAX_CONCEALED_FRAMES: u16 = 5;

macro_rules! debug {
    ($($arg:tt)*) => { eprintln!("[spore rtc] {}", format_args!($($arg)*)) };
}

/// Candidate lines in an SDP, for logging what ICE has to work with.
fn candidates(sdp: &str) -> Vec<&str> {
    sdp.lines().filter_map(|l| l.strip_prefix("a=candidate:")).collect()
}

/// Raw frame to JS: [channel id: u16 BE][is_text: u8][payload].
pub(crate) fn message_frame(channel: u16, is_text: bool, payload: &[u8]) -> InvokeResponseBody {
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
    /// Remote audio started; decoded PCM follows as frames on AUDIO_FRAME_CHANNEL.
    Track,
}

/// State shared between a peer's command handlers and its webrtc-rs event handler.
struct Shared {
    peer: u32,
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
        debug!("peer {} channel {id}: adopted (remote label {announce_label:?})", self.peer);
        if let Some(label) = announce_label {
            self.emit(RtcEvent::DataChannel { channel: id, label });
        }
        let shared = self.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(event) = dc.poll().await {
                match event {
                    DataChannelEvent::OnOpen => {
                        debug!("peer {} channel {id}: open", shared.peer);
                        shared.emit(RtcEvent::Open { channel: id })
                    }
                    DataChannelEvent::OnMessage(msg) => {
                        if let Err(e) = shared.to_js.send(message_frame(id, msg.is_string, &msg.data)) {
                            eprintln!("[spore rtc] message to webview failed: {e}");
                        }
                    }
                    DataChannelEvent::OnClose => break,
                    _ => {}
                }
            }
            debug!("peer {} channel {id}: closed", shared.peer);
            shared.channels.lock().await.remove(&id);
            shared.emit(RtcEvent::Close { channel: id });
        });
        id
    }
}

struct Handler(Arc<Shared>);

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        // Not `{}`: webrtc-rs' Display runs the related address into the port.
        let c = &event.candidate;
        debug!("peer {}: gathered {} {} {}:{} (related {}:{})", self.0.peer, c.protocol, c.typ, c.address, c.port, c.related_address, c.related_port);
    }

    async fn on_ice_candidate_error(&self, e: RTCPeerConnectionIceErrorEvent) {
        debug!("peer {}: ICE candidate error {} {} ({}, from {}:{})", self.0.peer, e.error_code, e.error_text, e.url, e.address, e.port);
    }

    async fn on_signaling_state_change(&self, state: RTCSignalingState) {
        debug!("peer {}: signaling {state}", self.0.peer);
    }

    async fn on_ice_connection_state_change(&self, state: RTCIceConnectionState) {
        debug!("peer {}: ICE connection {state}", self.0.peer);
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        debug!("peer {}: ICE gathering {state}", self.0.peer);
        if state == RTCIceGatheringState::Complete {
            let _ = self.0.gathered.send(true);
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        debug!("peer {}: connection {state}", self.0.peer);
        self.0.emit(RtcEvent::ConnectionState { state: state.to_string() });
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        let label = dc.label().await.unwrap_or_default();
        self.0.adopt_channel(dc, Some(label)).await;
    }

    async fn on_track(&self, track: Arc<dyn TrackRemote>) {
        debug!("peer {}: remote track", self.0.peer);
        self.0.emit(RtcEvent::Track);
        let shared = self.0.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = play_remote_audio(&shared, track).await {
                eprintln!("[spore rtc] remote audio stopped: {e}");
            }
        });
    }
}

/// Decodes the incoming Opus track to interleaved i16 PCM and streams it to the webview.
async fn play_remote_audio(shared: &Shared, track: Arc<dyn TrackRemote>) -> Result<(), String> {
    let mut decoder = opus::Decoder::new(OPUS_RATE, opus::Channels::Stereo).map_err(err)?;
    let mut pcm = vec![0i16; FRAME_SAMPLES * OPUS_CHANNELS * 6]; // room for Opus' max 120 ms frame
    let mut expected_seq: Option<u16> = None;
    let (mut received, mut concealed, mut late) = (0u64, 0u64, 0u64);
    let deliver = |samples_per_channel: usize, pcm: &[i16]| {
        let bytes: Vec<u8> = pcm[..samples_per_channel * OPUS_CHANNELS].iter().flat_map(|s| s.to_le_bytes()).collect();
        if let Err(e) = shared.to_js.send(message_frame(AUDIO_FRAME_CHANNEL, false, &bytes)) {
            eprintln!("[spore rtc] audio to webview failed: {e}");
        }
    };
    while let Some(event) = track.poll().await {
        match event {
            TrackRemoteEvent::OnRtpPacket(packet) => {
                let seq = packet.header.sequence_number;
                if let Some(expected) = expected_seq {
                    let gap = seq.wrapping_sub(expected);
                    if gap >= 0x8000 {
                        late += 1;
                        continue; // late or duplicate packet: its slot has already been played
                    }
                    // Conceal short losses with Opus PLC instead of a click/drop-out.
                    if gap > 0 {
                        debug!("peer {}: audio lost {gap} packet(s) before seq {seq}", shared.peer);
                        concealed += gap.min(MAX_CONCEALED_FRAMES) as u64;
                    }
                    for _ in 0..gap.min(MAX_CONCEALED_FRAMES) {
                        let n = decoder.decode(&[], &mut pcm, false).map_err(err)?;
                        deliver(n, &pcm);
                    }
                }
                if expected_seq.is_none() {
                    debug!("peer {}: first audio packet, seq {seq}, pt {}", shared.peer, packet.header.payload_type);
                }
                expected_seq = Some(seq.wrapping_add(1));
                received += 1;
                match decoder.decode(&packet.payload, &mut pcm, false) {
                    Ok(n) => deliver(n, &pcm),
                    Err(e) => eprintln!("[spore rtc] dropping undecodable audio packet: {e}"),
                }
            }
            TrackRemoteEvent::OnEnded => break,
            _ => {}
        }
    }
    debug!("peer {}: remote audio ended ({received} packets, {concealed} concealed, {late} late)", shared.peer);
    Ok(())
}

fn opus_codec() -> RTCRtpCodec {
    RTCRtpCodec {
        mime_type: MIME_TYPE_OPUS.to_owned(),
        clock_rate: OPUS_RATE,
        channels: OPUS_CHANNELS as u16,
        sdp_fmtp_line: "minptime=10;useinbandfec=1".to_owned(),
        rtcp_feedback: vec![],
    }
}

/// One listener's copy of a broadcast: its own track/SSRC on that listener's peer connection.
struct AudioSink {
    track: Arc<TrackLocalStaticSample>,
    ssrc: u32,
    sender: Arc<dyn RtpSender>,
    /// Known once the listener's answer has been applied.
    payload_type: Option<PayloadType>,
}

/// A broadcast: PCM from the webview, encoded to Opus once, sent to every listener.
struct AudioSource {
    encoder: opus::Encoder,
    pcm: Vec<i16>,
    sinks: Vec<AudioSink>,
}

impl AudioSource {
    async fn push(&mut self, samples: impl Iterator<Item = i16>) -> Result<(), String> {
        self.pcm.extend(samples);
        let frame_len = FRAME_SAMPLES * OPUS_CHANNELS;
        let mut packet = [0u8; 4000];
        while self.pcm.len() >= frame_len {
            let frame: Vec<i16> = self.pcm.drain(..frame_len).collect();
            let len = self.encoder.encode(&frame, &mut packet).map_err(err)?;
            let data = bytes::Bytes::copy_from_slice(&packet[..len]);
            let mut closed = Vec::new();
            for (i, sink) in self.sinks.iter_mut().enumerate() {
                if sink.payload_type.is_none() {
                    sink.payload_type = match sink.sender.get_parameters().await {
                        Ok(params) => {
                            let pt = params.rtp_parameters.codecs.first().map(|c| c.payload_type);
                            if let Some(pt) = pt {
                                debug!("audio sink ssrc {}: negotiated payload type {pt}", sink.ssrc);
                            }
                            pt
                        }
                        Err(e) => {
                            debug!("audio sink ssrc {}: dropped, no sender parameters: {e}", sink.ssrc);
                            closed.push(i);
                            continue;
                        }
                    };
                }
                let Some(pt) = sink.payload_type else { continue }; // not negotiated yet
                let sample = Sample { data: data.clone(), duration: FRAME_DURATION, ..Sample::new(Instant::now()) };
                if let Err(e) = sink.track.sample_writer(sink.ssrc, pt).write_sample(&sample).await {
                    debug!("audio sink ssrc {}: dropped, write failed: {e}", sink.ssrc);
                    closed.push(i); // the listener's connection is gone
                }
            }
            for i in closed.into_iter().rev() {
                self.sinks.remove(i);
            }
        }
        Ok(())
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
    sources: Mutex<HashMap<u32, Arc<Mutex<AudioSource>>>>,
    next_source: AtomicU32,
}

impl RtcState {
    async fn peer(&self, id: u32) -> Result<Arc<Peer>, String> {
        self.peers.lock().await.get(&id).cloned().ok_or_else(|| format!("No such peer {id}"))
    }

    async fn source(&self, id: u32) -> Result<Arc<Mutex<AudioSource>>, String> {
        self.sources.lock().await.get(&id).cloned().ok_or_else(|| format!("No such audio source {id}"))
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
    let id = state.next_peer.fetch_add(1, Ordering::Relaxed);
    debug!("peer {id}: new, ICE servers {ice_servers:?}");
    let (gathered, _) = watch::channel(false);
    let shared = Arc::new(Shared {
        peer: id,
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
    debug!("peer {}: created data channel {label:?} (ordered: {ordered})", peer.shared.peer);
    Ok(peer.shared.adopt_channel(dc, None).await)
}

/// Applies `desc` locally and returns it once ICE gathering is done, with all candidates
/// inlined: the signalling exchanges exactly one offer and one answer (no trickle ICE).
async fn finish_local_description(peer: &Peer, desc: RTCSessionDescription) -> Result<RTCSessionDescription, String> {
    let mut gathered = peer.shared.gathered.subscribe();
    peer.pc.set_local_description(desc).await.map_err(err)?;
    if tokio::time::timeout(ICE_GATHER_TIMEOUT, gathered.wait_for(|done| *done)).await.is_err() {
        debug!("peer {}: ICE gathering timed out after {ICE_GATHER_TIMEOUT:?}, sending what we have", peer.shared.peer);
    }
    let desc = peer.pc.local_description().await.ok_or_else(|| "No local description".to_string())?;
    let found = candidates(&desc.sdp);
    debug!("peer {}: local {} with {} candidate(s): {found:?}", peer.shared.peer, desc.sdp_type, found.len());
    Ok(desc)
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
    let found = candidates(&desc.sdp);
    debug!("peer {}: remote {} with {} candidate(s): {found:?}", peer.shared.peer, desc.sdp_type, found.len());
    peer.pc.set_remote_description(desc).await.map_err(|e| {
        debug!("peer {}: setting remote description failed: {e}", peer.shared.peer);
        err(e)
    })
}

pub(crate) fn header<T: std::str::FromStr>(request: &Request<'_>, name: &str) -> Result<T, String> {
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
        Some(dc) => {
            debug!("peer {}: closing channel {channel}", peer.shared.peer);
            dc.close().await.map_err(err)
        }
        None => Ok(()), // already closed
    }
}

#[tauri::command]
pub async fn rtc_close_peer(state: tauri::State<'_, RtcState>, peer: u32) -> Result<(), String> {
    let Some(peer) = state.peers.lock().await.remove(&peer) else {
        return Ok(()); // already closed
    };
    debug!("peer {}: closing", peer.shared.peer);
    peer.pc.close().await.map_err(err)
}

/// Starts a broadcast source; feed it with rtc_audio_push and attach it to peers with rtc_add_audio_track.
#[tauri::command]
pub async fn rtc_audio_source_new(state: tauri::State<'_, RtcState>) -> Result<u32, String> {
    let mut encoder = opus::Encoder::new(OPUS_RATE, opus::Channels::Stereo, opus::Application::Audio).map_err(err)?;
    encoder.set_bitrate(opus::Bitrate::Bits(128_000)).map_err(err)?;
    let source = AudioSource { encoder, pcm: Vec::new(), sinks: Vec::new() };
    let id = state.next_source.fetch_add(1, Ordering::Relaxed);
    state.sources.lock().await.insert(id, Arc::new(Mutex::new(source)));
    debug!("audio source {id}: new");
    Ok(id)
}

/// Adds the source's audio to a peer. Call before creating the offer.
#[tauri::command]
pub async fn rtc_add_audio_track(state: tauri::State<'_, RtcState>, peer: u32, source: u32) -> Result<(), String> {
    let peer = state.peer(peer).await?;
    let source = state.source(source).await?;
    let ssrc = rand_ssrc();
    let track = Arc::new(
        TrackLocalStaticSample::new(
            Instant::now(),
            MediaStreamTrack::new(
                "spore-radio".to_owned(),
                format!("audio-{ssrc}"),
                "Spore Radio".to_owned(),
                RtpCodecKind::Audio,
                vec![RTCRtpEncodingParameters {
                    rtp_coding_parameters: RTCRtpCodingParameters { ssrc: Some(ssrc), ..Default::default() },
                    codec: opus_codec(),
                    ..Default::default()
                }],
            ),
        )
        .map_err(err)?,
    );
    let sender = peer.pc.add_track(track.clone() as Arc<dyn TrackLocal>).await.map_err(err)?;
    debug!("peer {}: added audio track ssrc {ssrc}", peer.shared.peer);
    source.lock().await.sinks.push(AudioSink { track, ssrc, sender, payload_type: None });
    Ok(())
}

fn rand_ssrc() -> u32 {
    use std::hash::{BuildHasher, RandomState};
    RandomState::new().hash_one(Instant::now()) as u32
}

/// Body: interleaved stereo i16 little-endian PCM at 48 kHz. Header: `source`.
#[tauri::command]
pub async fn rtc_audio_push(state: tauri::State<'_, RtcState>, request: Request<'_>) -> Result<(), String> {
    let source_id: u32 = header(&request, "source")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("rtc_audio_push expects a raw byte body".into());
    };
    push_audio(&state, source_id, bytes).await
}

async fn push_audio(state: &RtcState, source_id: u32, bytes: &[u8]) -> Result<(), String> {
    let source = state.source(source_id).await?;
    let samples = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]));
    source.lock().await.push(samples).await
}

#[tauri::command]
pub async fn rtc_audio_source_close(state: tauri::State<'_, RtcState>, source: u32) -> Result<(), String> {
    state.sources.lock().await.remove(&source);
    debug!("audio source {source}: closed");
    Ok(())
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

    #[test]
    fn radio_audio_round_trip() {
        let app = tauri::test::mock_app();
        app.manage(RtcState::default());
        tauri::async_runtime::block_on(async {
            let state = app.state::<RtcState>();
            let (a_js, mut a_rx) = js_channel();
            let (b_js, mut b_rx) = js_channel();
            let a = rtc_new_peer(state.clone(), vec![], a_js).await.unwrap();
            let b = rtc_new_peer(state.clone(), vec![], b_js).await.unwrap();

            // Broadcaster: one source, one listener track.
            let source = rtc_audio_source_new(state.clone()).await.unwrap();
            rtc_add_audio_track(state.clone(), a, source).await.unwrap();
            let offer = rtc_create_offer(state.clone(), a).await.unwrap();
            assert!(offer.sdp.contains("opus/48000/2"));
            rtc_set_remote_description(state.clone(), b, offer).await.unwrap();
            let answer = rtc_create_answer(state.clone(), b).await.unwrap();
            rtc_set_remote_description(state.clone(), a, answer).await.unwrap();
            loop {
                if next_event(&mut a_rx, "connectionState").await["state"] == "connected" {
                    break;
                }
            }

            // 1 s of a 440 Hz stereo tone, pushed in 10 ms chunks like the worklet tap does.
            let tone: Vec<i16> = (0..48_000)
                .flat_map(|i| {
                    let v = ((i as f64 * 440.0 * std::f64::consts::TAU / 48_000.0).sin() * 12_000.0) as i16;
                    [v, v]
                })
                .collect();
            for chunk in tone.chunks(480 * 2) {
                let bytes: Vec<u8> = chunk.iter().flat_map(|s| s.to_le_bytes()).collect();
                push_audio(&state, source, &bytes).await.unwrap();
                tokio::time::sleep(Duration::from_millis(10)).await;
            }

            next_event(&mut b_rx, "track").await;
            let mut decoded: Vec<i16> = Vec::new();
            while decoded.len() < 30 * FRAME_SAMPLES * OPUS_CHANNELS {
                let (ch, is_text, data) = next_frame(&mut b_rx).await;
                assert_eq!((ch, is_text), (AUDIO_FRAME_CHANNEL, false));
                assert_eq!(data.len() % (OPUS_CHANNELS * 2), 0, "whole stereo i16 frames");
                decoded.extend(data.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])));
            }

            // Skip Opus' start-up, then check it's the tone: loud, and ~440 Hz (zero crossings, left channel).
            let left: Vec<i16> = decoded.iter().step_by(2).skip(4800).copied().collect();
            let rms = (left.iter().map(|&s| (s as f64).powi(2)).sum::<f64>() / left.len() as f64).sqrt();
            assert!(rms > 4000.0, "decoded audio too quiet (rms {rms})");
            let crossings = left.windows(2).filter(|w| (w[0] < 0) != (w[1] < 0)).count();
            let hz = crossings as f64 / 2.0 / (left.len() as f64 / 48_000.0);
            assert!((400.0..480.0).contains(&hz), "decoded tone is {hz:.0} Hz, expected ~440");

            rtc_audio_source_close(state.clone(), source).await.unwrap();
            rtc_close_peer(state.clone(), a).await.unwrap();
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

    /// Radio audio both ways: Rust broadcasts a 440 Hz tone to the browser, or decodes the
    /// browser's 440 Hz oscillator. The script checks the browser side; this checks the Rust side.
    #[test]
    #[ignore = "needs a browser; run via npm run test:rtc-interop"]
    fn audio_interop_with_browser() {
        let rust_broadcasts = std::env::var("SPORE_INTEROP_ROLE").as_deref() == Ok("offer");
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

            if rust_broadcasts {
                let source = rtc_audio_source_new(state.clone()).await.unwrap();
                rtc_add_audio_track(state.clone(), peer, source).await.unwrap();
                let offer = rtc_create_offer(state.clone(), peer).await.unwrap();
                std::fs::write(dir.join("offer.json"), serde_json::to_string(&offer).unwrap()).unwrap();
                let answer = serde_json::from_str(&wait_file(dir.join("answer.json")).await).unwrap();
                rtc_set_remote_description(state.clone(), peer, answer).await.unwrap();
                // Stream the tone in real time until the browser reports its measurement.
                let mut t = 0u64;
                while !dir.join("result.json").exists() {
                    let chunk: Vec<u8> = (0..480)
                        .flat_map(|_| {
                            t += 1;
                            let v = ((t as f64 * 440.0 * std::f64::consts::TAU / 48_000.0).sin() * 12_000.0) as i16;
                            [v, v]
                        })
                        .flat_map(|s| s.to_le_bytes())
                        .collect();
                    push_audio(&state, source, &chunk).await.unwrap();
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    assert!(t < 48_000 * 30, "browser never reported a result");
                }
            } else {
                let offer = serde_json::from_str(&wait_file(dir.join("offer.json")).await).unwrap();
                rtc_set_remote_description(state.clone(), peer, offer).await.unwrap();
                let answer = rtc_create_answer(state.clone(), peer).await.unwrap();
                std::fs::write(dir.join("answer.json"), serde_json::to_string(&answer).unwrap()).unwrap();
                // Collect 1 s of decoded audio and check it's the browser's 440 Hz oscillator.
                let mut left: Vec<i16> = Vec::new();
                while left.len() < 48_000 {
                    let body = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("no audio").unwrap();
                    if let InvokeResponseBody::Raw(f) = body {
                        assert_eq!(u16::from_be_bytes([f[0], f[1]]), AUDIO_FRAME_CHANNEL);
                        left.extend(f[3..].chunks_exact(4).map(|b| i16::from_le_bytes([b[0], b[1]])));
                    }
                }
                let left = &left[9600..]; // skip start-up
                let crossings = left.windows(2).filter(|w| (w[0] < 0) != (w[1] < 0)).count();
                let hz = crossings as f64 / 2.0 / (left.len() as f64 / 48_000.0);
                assert!((400.0..480.0).contains(&hz), "decoded browser audio is {hz:.0} Hz, expected ~440");
                println!("decoded browser audio: {hz:.0} Hz");
            }
            rtc_close_peer(state.clone(), peer).await.unwrap();
        });
    }
}
