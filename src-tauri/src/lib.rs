mod contract_pointer;
mod notes;
mod rtc;
mod rtc_node;
mod scanner;
mod system_audio;
mod transfers;
mod ws_proxy;

use scanner::{scan_folder, hash_file_blake3, update_track_tags, TrackMetadata, UpdateTagPayload};
use std::path::PathBuf;
use tauri::Manager;
use transfers::{
    cancel_download_part as cancel_part_impl, default_download_dir, finalize_download as finalize_impl,
    read_file_chunk as read_chunk_impl, write_file_chunk as write_chunk_impl,
};

/// Runs file-hashing work on the blocking thread pool so it never stalls the main (UI) thread.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Background task failed: {}", e))?
}

#[tauri::command]
async fn scan_music_folder(folder_path: String) -> Result<Vec<TrackMetadata>, String> {
    blocking(move || scan_folder(folder_path)).await
}

#[tauri::command]
async fn compute_file_hash(file_path: String) -> Result<String, String> {
    blocking(move || hash_file_blake3(file_path)).await
}

#[tauri::command]
async fn save_track_tags(payload: UpdateTagPayload) -> Result<TrackMetadata, String> {
    blocking(move || update_track_tags(payload)).await
}

#[tauri::command]
async fn read_track_notes(track_path: String) -> Result<notes::TrackNotes, String> {
    blocking(move || notes::read_track_notes(std::path::Path::new(&track_path))).await
}

#[tauri::command]
async fn save_note_file(file_path: String, content: String) -> Result<(), String> {
    blocking(move || notes::save_note_file(std::path::Path::new(&file_path), &content)).await
}

/// The scanned library outgrows WebKit's ~5 MB localStorage quota, so it lives in a file instead.
fn library_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data dir: {}", e))?;
    Ok(dir.join("library.json"))
}

/// Returns the saved library, or `null` if none has been saved yet.
#[tauri::command]
async fn load_library(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, String> {
    let path = library_path(&app)?;
    blocking(move || match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| format!("Corrupt library file {}: {}", path.display(), e)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Failed to read {}: {}", path.display(), e)),
    })
    .await
}

#[tauri::command]
async fn save_library(app: tauri::AppHandle, tracks: serde_json::Value) -> Result<(), String> {
    let path = library_path(&app)?;
    blocking(move || {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
        }
        // Write then rename, so a crash mid-write can't leave a truncated library behind.
        let tmp = path.with_extension("json.tmp");
        let bytes = serde_json::to_vec(&tracks).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, bytes).map_err(|e| format!("Failed to write {}: {}", tmp.display(), e))?;
        std::fs::rename(&tmp, &path).map_err(|e| format!("Failed to replace {}: {}", path.display(), e))
    })
    .await
}

#[tauri::command]
fn get_default_download_dir() -> Result<String, String> {
    default_download_dir()
}

/// Raw bytes back to the page (an ArrayBuffer), not a JSON number array.
#[tauri::command]
async fn read_file_chunk(file_path: String, offset: u64, length: usize) -> Result<tauri::ipc::Response, String> {
    blocking(move || read_chunk_impl(&file_path, offset, length))
        .await
        .map(tauri::ipc::Response::new)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChunkTarget {
    dest_dir: String,
    filename: String,
    offset: u64,
}

/// Body: the chunk's raw bytes. `Spore-Chunk` header: URI-encoded JSON `{destDir, filename, offset}`
/// (header values must be ASCII and paths need not be).
#[tauri::command]
async fn write_file_chunk(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("write_file_chunk expects raw bytes".to_string());
    };
    let header = request
        .headers()
        .get("Spore-Chunk")
        .and_then(|v| v.to_str().ok())
        .ok_or("write_file_chunk: missing Spore-Chunk header")?;
    let target: ChunkTarget = serde_json::from_slice(&transfers::percent_decode(header))
        .map_err(|e| format!("write_file_chunk: bad Spore-Chunk header: {}", e))?;
    let data = data.clone();
    blocking(move || write_chunk_impl(&target.dest_dir, &target.filename, target.offset, &data)).await
}

#[tauri::command]
async fn finalize_download(
    dest_dir: String,
    filename: String,
    expected_blake3: String,
) -> Result<String, String> {
    blocking(move || finalize_impl(&dest_dir, &filename, &expected_blake3)).await
}

#[tauri::command]
fn cancel_download_part(dest_dir: String, filename: String) -> Result<(), String> {
    cancel_part_impl(&dest_dir, &filename)
}

#[tauri::command]
fn get_freenet_proxy_ws_url(target_url: String) -> Result<String, String> {
    ws_proxy::get_proxy_ws_url(&target_url)
}

/// WebKitGTK setup for P2P and radio:
/// - WebRTC: switched off by default, so `RTCPeerConnection` doesn't exist. (Many WebKitGTK builds
///   also compile it out; then the Rust backend in rtc.rs takes over.) The window starts loading
///   before `setup` runs and WebKit decides which APIs a page gets at load time, so reload once.
/// - Microphone: wry only answers permission requests when given a handler, which Tauri doesn't
///   do, so WebKit denies `getUserMedia`. Grant audio-only capture (radio mic/line-in) and device
///   listing; camera and screen requests keep WebKit's default (deny).
/// The e2e harness's run (`SPORE_E2E=1`, e2e/): mock capture devices, and the page's test handle. Debug builds
/// only, so a release build never fakes its microphone whatever its environment says.
#[tauri::command]
fn e2e_mode() -> bool {
    cfg!(debug_assertions) && std::env::var("SPORE_E2E").is_ok_and(|v| v == "1")
}

#[cfg(target_os = "linux")]
fn configure_webkitgtk_media(webview: tauri::webview::PlatformWebview) {
    use webkit2gtk::glib::prelude::*;
    use webkit2gtk::{
        DeviceInfoPermissionRequest, PermissionRequestExt, SettingsExt, UserMediaPermissionRequest,
        UserMediaPermissionRequestExt, WebViewExt,
    };
    let view = webview.inner();

    view.connect_permission_request(|_, request| {
        let allowed = match request.downcast_ref::<UserMediaPermissionRequest>() {
            Some(media) => media.is_for_audio_device() && !media.is_for_video_device(),
            None => request.is::<DeviceInfoPermissionRequest>(),
        };
        if allowed {
            request.allow();
        }
        allowed // false: let WebKit apply its default
    });

    let Some(settings) = view.settings() else {
        eprintln!("[spore] WebKitGTK settings unavailable; WebRTC and media capture stay disabled");
        return;
    };
    if e2e_mode() {
        // The e2e harness: WebKit's mock microphone (a tone) instead of any real device.
        settings.set_enable_mock_capture_devices(true);
    }
    if settings.enables_webrtc() && settings.enables_media_stream() {
        return;
    }
    settings.set_enable_webrtc(true);
    settings.set_enable_media_stream(true);
    view.reload();
}

/// WebKitGTK only hands media URLs with allow-listed schemes to GStreamer (blob, data, file, http(s),
/// mediasourceblob, mediastream); local tracks play from Tauri's `asset://`, which it refuses as
/// "source not supported". WEBKIT_GST_ALLOWED_URI_PROTOCOLS extends that list; the web process
/// inherits it, so it has to be set before the webview starts.
#[cfg(target_os = "linux")]
fn allow_asset_media() {
    const VAR: &str = "WEBKIT_GST_ALLOWED_URI_PROTOCOLS";
    let current = std::env::var(VAR).unwrap_or_default();
    if current.split(',').any(|p| p.trim().eq_ignore_ascii_case("asset")) {
        return;
    }
    let value = if current.trim().is_empty() { "asset".to_owned() } else { format!("{current},asset") };
    // SAFETY: called first thing in run(), before any other thread exists.
    unsafe { std::env::set_var(VAR, value) };
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    allow_asset_media();

    // webrtc-rs logs through `tracing`; RUST_LOG overrides the default. It's held to errors by
    // default: it warns on every early ICE packet, which is routine.
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn,rtc=error")),
        )
        .with_writer(std::io::stderr)
        .init();

    let builder = tauri::Builder::default();
    // A second launch (Radica's "Tune In on Spore" opening a spore:radio: link) hands its URL to the
    // running window instead of starting a second Spore. Must be the first plugin.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));
    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .manage(rtc::RtcState::default())
        .manage(rtc_node::RtcNodeState::default())
        .manage(system_audio::SystemAudioState::default())
        .setup(|app| {
            // Installers register spore: themselves; this also covers dev builds and AppImages.
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                if let Err(e) = app.deep_link().register_all() {
                    eprintln!("[spore] could not register spore: links: {e}");
                }
            }
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                window.with_webview(configure_webkitgtk_media)?;
            }
            #[cfg(not(target_os = "linux"))]
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            e2e_mode,
            scan_music_folder,
            compute_file_hash,
            save_track_tags,
            read_track_notes,
            save_note_file,
            load_library,
            save_library,
            get_default_download_dir,
            read_file_chunk,
            write_file_chunk,
            finalize_download,
            cancel_download_part,
            get_freenet_proxy_ws_url,
            rtc::rtc_new_peer,
            rtc::rtc_create_data_channel,
            rtc::rtc_create_offer,
            rtc::rtc_create_answer,
            rtc::rtc_set_remote_description,
            rtc::rtc_send,
            rtc::rtc_close_channel,
            rtc::rtc_close_peer,
            rtc::rtc_audio_source_new,
            rtc::rtc_add_audio_track,
            rtc::rtc_audio_push,
            rtc::rtc_audio_source_close,
            rtc_node::rtc_node_start,
            rtc_node::rtc_node_stop,
            rtc_node::rtc_node_check_update,
            rtc_node::rtc_node_update,
            rtc_node::rtc_node_graph_svg,
            rtc_node::rtc_node_addrs,
            rtc_node::rtc_node_open_admin,
            rtc_node::radio_encode_start,
            rtc_node::radio_encode,
            rtc_node::radio_encode_stop,
            rtc_node::radio_decode,
            rtc_node::radio_decode_reset,
            system_audio::system_audio_devices,
            system_audio::system_audio_start,
            system_audio::system_audio_stop,
            contract_pointer::verify_contract_pointer
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<rtc_node::RtcNodeState>().kill();
            }
        });
}
