use lofty::file::TaggedFileExt;
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_READ_BYTES: u64 = 64 * 1024;
const MAX_NOTE_CHARS: usize = 6000;
const MIN_MEANINGFUL_CHARS: usize = 4;
const ALLOWED_NOTE_EXTENSIONS: &[&str] = &["description", "txt", "nfo", "md"];
const TRACK_NOTE_EXTENSIONS: &[&str] = &["description", "txt", "nfo", "md"];
const AUDIO_EXTENSIONS: &[&str] = &["mp3", "flac", "wav", "ogg", "opus", "m4a", "aac", "aiff"];
const PLAYLIST_NOTE_CANDIDATES: &[&str] = &[
    "_descrizione playlist.description",
    "_description.description",
    "playlist.description",
    "album.description",
    "description.txt",
    "notes.txt",
    "readme.txt",
    "readme.md",
    "info.nfo",
];

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct TrackNotes {
    pub track_notes: String,
    pub track_source: Option<String>,
    pub playlist_notes: String,
    pub playlist_source: Option<String>,
    pub track_sidecar_path: String,
    pub playlist_sidecar_path: String,
}

fn normalize_newlines(raw: &str) -> String {
    let without_bom = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    without_bom.replace("\r\n", "\n").replace('\r', "\n")
}

fn collapse_excess_newlines(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut newline_run = 0usize;
    for ch in input.chars() {
        if ch == '\n' {
            newline_run += 1;
            if newline_run <= 2 {
                out.push('\n');
            }
        } else {
            newline_run = 0;
            out.push(ch);
        }
    }
    out
}

fn truncate_chars(text: String, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text;
    }
    let mut truncated: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    truncated.push('…');
    truncated
}

fn clean_note_text(raw: &str) -> String {
    let normalized = normalize_newlines(raw);
    let collapsed = collapse_excess_newlines(normalized.trim());
    let meaningful = collapsed.chars().filter(|c| !c.is_whitespace()).count();
    if meaningful < MIN_MEANINGFUL_CHARS {
        return String::new();
    }
    truncate_chars(collapsed, MAX_NOTE_CHARS)
}

fn read_note_file_clean(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(MAX_READ_BYTES).read_to_end(&mut buf).ok()?;
    let raw = String::from_utf8_lossy(&buf);
    let cleaned = clean_note_text(&raw);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn read_embedded_tag_note(track_path: &Path) -> Option<String> {
    let tagged_file = Probe::open(track_path).and_then(|p| p.read()).ok()?;
    let tag = tagged_file
        .primary_tag()
        .or_else(|| tagged_file.first_tag())?;
    let raw = tag
        .get_string(&ItemKey::Description)
        .map(str::to_owned)
        .or_else(|| tag.comment().map(|c| c.into_owned()))?;
    let cleaned = clean_note_text(&raw);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn lowercase_ext(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default()
}

fn lowercase_stem(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default()
}

fn file_name_string(path: &Path) -> Option<String> {
    path.file_name().and_then(|s| s.to_str()).map(str::to_owned)
}

/// Lazily reads sidecar liner notes for a track and its containing folder.
pub fn read_track_notes(track_path: &Path) -> Result<TrackNotes, String> {
    let parent = track_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "Track has no parent directory".to_string())?;
    let stem = track_path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "Invalid track filename".to_string())?;

    let mut result = TrackNotes {
        track_sidecar_path: parent
            .join(format!("{stem}.description"))
            .to_string_lossy()
            .into_owned(),
        playlist_sidecar_path: parent
            .join("playlist.description")
            .to_string_lossy()
            .into_owned(),
        ..TrackNotes::default()
    };

    // 1. Track-level sidecar files (<stem>.description, .txt, .nfo, .md), else embedded tag.
    let mut found_track_file = false;
    for ext in TRACK_NOTE_EXTENSIONS {
        let candidate = parent.join(format!("{stem}.{ext}"));
        if candidate.is_file() {
            if let Some(text) = read_note_file_clean(&candidate) {
                result.track_notes = text;
                result.track_source = file_name_string(&candidate);
                result.track_sidecar_path = candidate.to_string_lossy().into_owned();
                found_track_file = true;
                break;
            }
        }
    }
    if !found_track_file {
        if let Some(text) = read_embedded_tag_note(track_path) {
            result.track_notes = text;
            result.track_source = Some("Audio Tag (Comment)".to_string());
        }
    }

    // 2. Folder-level / playlist notes in the same directory (non-recursive).
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    let mut audio_stems: HashSet<String> = HashSet::new();

    if let Ok(entries) = fs::read_dir(parent) {
        for entry in entries.filter_map(|e| e.ok()) {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = file_name_string(&path) else {
                continue;
            };
            let ext = lowercase_ext(&path);
            if AUDIO_EXTENSIONS.contains(&ext.as_str()) {
                audio_stems.insert(lowercase_stem(&path));
            }
            files.push((name.to_lowercase(), path));
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    // Priority 1: well-known folder/playlist filenames.
    let mut known_existing: Option<PathBuf> = None;
    for wanted in PLAYLIST_NOTE_CANDIDATES {
        if let Some((_, path)) = files.iter().find(|(lower, _)| lower == wanted) {
            if known_existing.is_none() {
                known_existing = Some(path.clone());
                result.playlist_sidecar_path = path.to_string_lossy().into_owned();
            }
            if let Some(text) = read_note_file_clean(path) {
                result.playlist_notes = text;
                result.playlist_source = file_name_string(path);
                result.playlist_sidecar_path = path.to_string_lossy().into_owned();
                break;
            }
        }
    }

    // Priority 2: any unmatched *.description file in the folder.
    if result.playlist_notes.is_empty() {
        for (_, path) in &files {
            if lowercase_ext(path) == "description" && !audio_stems.contains(&lowercase_stem(path))
            {
                if let Some(text) = read_note_file_clean(path) {
                    result.playlist_notes = text;
                    result.playlist_source = file_name_string(path);
                    result.playlist_sidecar_path = path.to_string_lossy().into_owned();
                    break;
                }
            }
        }
    }

    // Priority 3: any unmatched *.nfo file in the folder.
    if result.playlist_notes.is_empty() {
        for (_, path) in &files {
            if lowercase_ext(path) == "nfo" && !audio_stems.contains(&lowercase_stem(path)) {
                if let Some(text) = read_note_file_clean(path) {
                    result.playlist_notes = text;
                    result.playlist_source = file_name_string(path);
                    result.playlist_sidecar_path = path.to_string_lossy().into_owned();
                    break;
                }
            }
        }
    }

    Ok(result)
}

/// Saves or deletes a sidecar note file without modifying audio files.
pub fn save_note_file(file_path: &Path, content: &str) -> Result<(), String> {
    let ext = lowercase_ext(file_path);
    if !ALLOWED_NOTE_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!(
            "Unsupported note file extension '.{}' (allowed: {})",
            ext,
            ALLOWED_NOTE_EXTENSIONS.join(", ")
        ));
    }

    let parent = file_path
        .parent()
        .filter(|p| p.is_dir())
        .ok_or_else(|| "Target directory does not exist".to_string())?;
    let _ = parent;

    let normalized = normalize_newlines(content);
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        if file_path.exists() {
            fs::remove_file(file_path)
                .map_err(|e| format!("Failed to remove empty note file: {}", e))?;
        }
        return Ok(());
    }

    let text = truncate_chars(trimmed.to_owned(), MAX_NOTE_CHARS);
    // Direct write works reliably across local disks and Windows SMB shares.
    fs::write(file_path, text.as_bytes()).map_err(|e| format!("Failed to write note file: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "spore-notes-test-{label}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn reads_description_and_skips_tiny_files() {
        let dir = TempDir::new("tiny");
        let track = dir.path().join("001 - Track.mp3");
        let tiny_track = dir.path().join("002 - Empty.mp3");
        let zero_track = dir.path().join("003 - Zero.mp3");
        fs::write(&track, b"fake").unwrap();
        fs::write(&tiny_track, b"fake").unwrap();
        fs::write(&zero_track, b"fake").unwrap();
        fs::write(dir.path().join("001 - Track.description"), b"Recorded in 1954.").unwrap();
        fs::write(dir.path().join("002 - Empty.description"), b"abc").unwrap();
        fs::write(dir.path().join("003 - Zero.description"), b"").unwrap();

        let n1 = read_track_notes(&track).unwrap();
        assert_eq!(n1.track_notes, "Recorded in 1954.");
        assert_eq!(n1.track_source.as_deref(), Some("001 - Track.description"));

        let n2 = read_track_notes(&tiny_track).unwrap();
        assert!(n2.track_notes.is_empty());
        assert!(n2.track_source.is_none());

        let n3 = read_track_notes(&zero_track).unwrap();
        assert!(n3.track_notes.is_empty());
        assert!(n3.track_source.is_none());
    }

    #[test]
    fn falls_back_to_txt_when_description_missing_or_empty() {
        let dir = TempDir::new("fallback");
        let track = dir.path().join("004 - Song.mp3");
        fs::write(&track, b"fake").unwrap();
        fs::write(dir.path().join("004 - Song.description"), b"   ").unwrap();
        fs::write(dir.path().join("004 - Song.txt"), b"Liner note from txt").unwrap();

        let notes = read_track_notes(&track).unwrap();
        assert_eq!(notes.track_notes, "Liner note from txt");
        assert_eq!(notes.track_source.as_deref(), Some("004 - Song.txt"));
        assert!(notes.track_sidecar_path.ends_with("004 - Song.txt"));
    }

    #[test]
    fn reads_folder_notes_without_confusing_sibling_tracks() {
        let dir = TempDir::new("folder");
        let track1 = dir.path().join("001 - Alpha.mp3");
        let track2 = dir.path().join("002 - Beta.mp3");
        fs::write(&track1, b"fake").unwrap();
        fs::write(&track2, b"fake").unwrap();
        fs::write(dir.path().join("001 - Alpha.description"), b"Track one story").unwrap();
        fs::write(dir.path().join("002 - Beta.description"), b"Track two story").unwrap();

        // No folder note present: track2's description must NOT become playlist_notes.
        let none = read_track_notes(&track1).unwrap();
        assert!(none.playlist_notes.is_empty());
        assert!(none.playlist_source.is_none());
        assert!(none.playlist_sidecar_path.ends_with("playlist.description"));

        // Unmatched *.description should be picked up.
        let unmatched = dir.path().join("session_notes.description");
        fs::write(&unmatched, b"Jump Blues compilation").unwrap();
        let with_unmatched = read_track_notes(&track1).unwrap();
        assert_eq!(with_unmatched.playlist_notes, "Jump Blues compilation");
        assert_eq!(
            with_unmatched.playlist_source.as_deref(),
            Some("session_notes.description")
        );

        // Exact Priority 1 name wins over unmatched *.description.
        let canonical = dir.path().join("_descrizione playlist.description");
        fs::write(&canonical, b"Descrizione ufficiale della playlist").unwrap();
        let with_canonical = read_track_notes(&track1).unwrap();
        assert_eq!(
            with_canonical.playlist_notes,
            "Descrizione ufficiale della playlist"
        );
        assert_eq!(
            with_canonical.playlist_source.as_deref(),
            Some("_descrizione playlist.description")
        );
    }

    #[test]
    fn normalizes_bom_crlf_and_truncates() {
        let dir = TempDir::new("norm");
        let track = dir.path().join("005 - Long.mp3");
        fs::write(&track, b"fake").unwrap();
        let raw = "\u{feff}Line 1\r\n\r\n\r\n\r\nLine 2\rLine 3  ";
        fs::write(dir.path().join("005 - Long.description"), raw.as_bytes()).unwrap();

        let notes = read_track_notes(&track).unwrap();
        assert_eq!(notes.track_notes, "Line 1\n\nLine 2\nLine 3");

        let huge = "a".repeat(MAX_NOTE_CHARS + 50);
        fs::write(dir.path().join("005 - Long.description"), huge.as_bytes()).unwrap();
        let trunc = read_track_notes(&track).unwrap();
        assert_eq!(trunc.track_notes.chars().count(), MAX_NOTE_CHARS);
        assert!(trunc.track_notes.ends_with('…'));
    }

    #[test]
    fn save_note_file_creates_updates_deletes_and_validates_ext() {
        let dir = TempDir::new("save");
        let note = dir.path().join("001 - Demo.description");

        save_note_file(&note, "  First line\r\nSecond line  ").unwrap();
        assert_eq!(fs::read_to_string(&note).unwrap(), "First line\nSecond line");

        save_note_file(&note, "Updated text").unwrap();
        assert_eq!(fs::read_to_string(&note).unwrap(), "Updated text");

        save_note_file(&note, "   \n  ").unwrap();
        assert!(!note.exists());

        // Reject disallowed extensions.
        assert!(save_note_file(&dir.path().join("song.mp3"), "nope").is_err());
        assert!(save_note_file(&dir.path().join("evil.exe"), "nope").is_err());
    }
}
