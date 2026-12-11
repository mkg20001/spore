//! "Capture System Audio" for the radio on Linux. WebKitGTK's getDisplayMedia() only shares video
//! (asking for audio fails with "Invalid constraint"), and GStreamer's PipeWire device provider
//! hides the sink monitors from getUserMedia, so record the default sink's monitor through libpulse
//! (PipeWire serves it via pipewire-pulse) and stream it to the webview as raw PCM. Other platforms
//! keep using getDisplayMedia, which can share audio there.

use std::sync::Mutex;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;

#[cfg(target_os = "linux")]
struct Capture {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    thread: std::thread::JoinHandle<()>,
}

#[cfg(target_os = "linux")]
impl Capture {
    fn stop(self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        // The reader wakes every chunk (20 ms), sees the flag and exits.
        let _ = self.thread.join();
    }
}

#[derive(Default)]
pub struct SystemAudioState {
    #[cfg(target_os = "linux")]
    capture: Mutex<Option<Capture>>,
    #[cfg(not(target_os = "linux"))]
    _unused: Mutex<()>,
}

/// An output that can be captured: `name` is its monitor source, `description` e.g. "Monitor of …".
#[derive(serde::Serialize)]
pub struct MonitorDevice {
    name: String,
    description: String,
}

/// Lists the monitor of every output. `async` keeps the blocking libpulse calls off the main thread.
#[tauri::command(async)]
pub fn system_audio_devices() -> Result<Vec<MonitorDevice>, String> {
    #[cfg(target_os = "linux")]
    return linux::monitors();
    #[cfg(not(target_os = "linux"))]
    Err("native system audio capture is Linux-only; use getDisplayMedia".into())
}

/// Starts streaming `device` (a monitor name from system_audio_devices; none: the default output's)
/// to `on_pcm` as interleaved stereo S16LE at 48 kHz (20 ms per message, matching rtc.ts'
/// PcmPlayer). A read error is sent as a JSON string and ends the capture. Replaces a capture that
/// is already running.
#[tauri::command(async)]
pub fn system_audio_start(
    state: State<'_, SystemAudioState>,
    device: Option<String>,
    on_pcm: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let mut slot = state.capture.lock().map_err(|e| e.to_string())?;
        if let Some(old) = slot.take() {
            old.stop();
        }
        *slot = Some(linux::start(device, on_pcm)?);
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (state, device, on_pcm);
        Err("native system audio capture is Linux-only; use getDisplayMedia".into())
    }
}

#[tauri::command(async)]
pub fn system_audio_stop(state: State<'_, SystemAudioState>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if let Some(capture) = state.capture.lock().map_err(|e| e.to_string())?.take() {
        capture.stop();
    }
    #[cfg(not(target_os = "linux"))]
    let _ = state;
    Ok(())
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{Capture, MonitorDevice};
    use libpulse_binding::callbacks::ListResult;
    use libpulse_binding::context::{self, Context};
    use libpulse_binding::mainloop::standard::{IterateResult, Mainloop};
    use libpulse_binding::operation;
    use libpulse_binding::def::BufferAttr;
    use libpulse_binding::sample::{Format, Spec};
    use libpulse_binding::stream::Direction;
    use libpulse_simple_binding::Simple;
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use tauri::ipc::{Channel, InvokeResponseBody};

    const RATE: u32 = 48_000;
    const CHUNK_BYTES: usize = (RATE as usize / 50) * 2 * 2; // 20 ms, stereo, 16-bit

    pub(super) fn monitors() -> Result<Vec<MonitorDevice>, String> {
        let fail = |what: &str| format!("could not list audio outputs (PulseAudio/PipeWire): {what}");
        let mut mainloop = Mainloop::new().ok_or_else(|| fail("no mainloop"))?;
        let mut ctx = Context::new(&mainloop, "Spore").ok_or_else(|| fail("no context"))?;
        ctx.connect(None, context::FlagSet::NOFLAGS, None).map_err(|e| fail(&format!("{e}")))?;
        let iterate = |mainloop: &mut Mainloop| match mainloop.iterate(true) {
            IterateResult::Success(_) => Ok(()),
            IterateResult::Quit(_) => Err(fail("mainloop quit")),
            IterateResult::Err(e) => Err(fail(&format!("{e}"))),
        };
        loop {
            iterate(&mut mainloop)?;
            match ctx.get_state() {
                context::State::Ready => break,
                context::State::Failed | context::State::Terminated => return Err(fail(&format!("{}", ctx.errno()))),
                _ => {}
            }
        }
        let found = Rc::new(RefCell::new(Vec::new()));
        let op = ctx.introspect().get_source_info_list({
            let found = found.clone();
            move |item| {
                if let ListResult::Item(info) = item
                    && info.monitor_of_sink.is_some()
                    && let Some(name) = &info.name
                {
                    found.borrow_mut().push(MonitorDevice {
                        name: name.to_string(),
                        description: info.description.as_deref().unwrap_or(name).to_string(),
                    });
                }
            }
        });
        loop {
            match op.get_state() {
                operation::State::Running => iterate(&mut mainloop)?,
                operation::State::Done => break,
                operation::State::Cancelled => return Err(fail("listing cancelled")),
            }
        }
        ctx.disconnect();
        Ok(found.take())
    }

    fn open(device: Option<&str>) -> Result<Simple, String> {
        let spec = Spec { format: Format::S16le, channels: 2, rate: RATE };
        // Without fragsize the server picks ~2 s fragments, i.e. 2 s of capture latency.
        let attr = BufferAttr {
            maxlength: u32::MAX,
            tlength: u32::MAX,
            prebuf: u32::MAX,
            minreq: u32::MAX,
            fragsize: CHUNK_BYTES as u32,
        };
        Simple::new(
            None,
            "Spore",
            Direction::Record,
            Some(device.unwrap_or("@DEFAULT_MONITOR@")),
            "Radio system audio",
            &spec,
            None,
            Some(&attr),
        )
        .map_err(|e| format!("could not open the system audio monitor (PulseAudio/PipeWire): {e}"))
    }

    /// Opens the monitor on the reader thread and returns once it is open, or with its error.
    pub(super) fn start(device: Option<String>, on_pcm: Channel<InvokeResponseBody>) -> Result<Capture, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let (opened_tx, opened_rx) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("system-audio".into())
            .spawn({
                let stop = stop.clone();
                move || {
                    let pa = match open(device.as_deref()) {
                        Ok(pa) => {
                            let _ = opened_tx.send(Ok(()));
                            pa
                        }
                        Err(e) => {
                            let _ = opened_tx.send(Err(e));
                            return;
                        }
                    };
                    let mut buf = vec![0u8; CHUNK_BYTES];
                    while !stop.load(Ordering::Relaxed) {
                        if let Err(e) = pa.read(&mut buf) {
                            let msg = format!("system audio capture stopped: {e}");
                            eprintln!("[spore] {msg}");
                            let _ = on_pcm.send(InvokeResponseBody::Json(serde_json::to_string(&msg).unwrap()));
                            return;
                        }
                        if on_pcm.send(InvokeResponseBody::Raw(buf.clone())).is_err() {
                            return; // webview gone
                        }
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        match opened_rx.recv() {
            Ok(Ok(())) => Ok(Capture { stop, thread }),
            Ok(Err(e)) => Err(e),
            Err(_) => Err("system audio thread exited before opening the monitor".into()),
        }
    }

    #[cfg(test)]
    mod tests {
        /// Needs a PulseAudio/PipeWire server: `cargo test -- --ignored system_audio`.
        #[test]
        #[ignore]
        fn reads_from_default_monitor() {
            let pa = super::open(None).unwrap();
            let mut buf = vec![0u8; super::CHUNK_BYTES];
            pa.read(&mut buf).unwrap();
        }

        #[test]
        #[ignore]
        fn lists_and_reads_every_monitor() {
            let monitors = super::monitors().unwrap();
            assert!(!monitors.is_empty());
            for m in monitors {
                let pa = super::open(Some(&m.name)).unwrap();
                let mut buf = vec![0u8; super::CHUNK_BYTES];
                pa.read(&mut buf).unwrap();
                println!("{} ({})", m.description, m.name);
            }
        }
    }
}
