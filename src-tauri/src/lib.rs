mod scanner;
mod transfers;
mod ws_proxy;

use scanner::{scan_folder, hash_file_blake3, update_track_tags, TrackMetadata, UpdateTagPayload};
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
fn get_default_download_dir() -> Result<String, String> {
    default_download_dir()
}

#[tauri::command]
fn read_file_chunk(file_path: String, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    read_chunk_impl(&file_path, offset, length)
}

#[tauri::command]
fn write_file_chunk(
    dest_dir: String,
    filename: String,
    offset: u64,
    data: Vec<u8>,
) -> Result<String, String> {
    write_chunk_impl(&dest_dir, &filename, offset, &data)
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            scan_music_folder,
            compute_file_hash,
            save_track_tags,
            get_default_download_dir,
            read_file_chunk,
            write_file_chunk,
            finalize_download,
            cancel_download_part,
            get_freenet_proxy_ws_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
