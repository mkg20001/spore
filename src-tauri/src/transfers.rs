use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

/// Turn a peer-supplied relative path into one that cannot leave the download directory.
fn sanitize_path(name: &str) -> PathBuf {
    let safe: PathBuf = name
        .split(['/', '\\'])
        // Windows ignores trailing dots and spaces, so ".. " would otherwise still mean "..".
        .map(|seg| seg.trim_end_matches(['.', ' ']))
        .filter(|seg| !seg.is_empty())
        .map(|seg| {
            seg.chars()
                .map(|c| match c {
                    '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
                    c if c.is_control() => '_',
                    c => c,
                })
                .collect::<String>()
        })
        .collect();
    if safe.as_os_str().is_empty() {
        PathBuf::from("download.bin")
    } else {
        safe
    }
}

fn part_path(dir: &Path, rel: &Path) -> PathBuf {
    let mut p = dir.join(rel).into_os_string();
    p.push(".part");
    p.into()
}

pub fn default_download_dir() -> Result<String, String> {
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let p = PathBuf::from(profile).join("Downloads").join("Spore");
        return Ok(p.to_string_lossy().to_string());
    }
    if let Ok(home) = std::env::var("HOME") {
        let p = PathBuf::from(home).join("Downloads").join("Spore");
        return Ok(p.to_string_lossy().to_string());
    }
    Ok("SporeDownloads".to_string())
}

/// Decodes `encodeURIComponent` output (`%XX` escapes); anything malformed is kept as is.
pub fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16);
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    out
}

pub fn read_file_chunk(file_path: &str, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    let mut file = File::open(file_path).map_err(|e| format!("Failed to open file: {}", e))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("Failed to seek file: {}", e))?;
    let mut buf = vec![0u8; length];
    let n = file
        .read(&mut buf)
        .map_err(|e| format!("Failed to read file: {}", e))?;
    buf.truncate(n);
    Ok(buf)
}

pub fn write_file_chunk(
    dest_dir: &str,
    filename: &str,
    offset: u64,
    data: &[u8],
) -> Result<String, String> {
    let dir = Path::new(dest_dir);
    let part_path = part_path(dir, &sanitize_path(filename));
    fs::create_dir_all(part_path.parent().unwrap_or(dir))
        .map_err(|e| format!("Failed to create download dir: {}", e))?;

    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .open(&part_path)
        .map_err(|e| format!("Failed to open part file: {}", e))?;

    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("Failed to seek part file: {}", e))?;
    file.write_all(data)
        .map_err(|e| format!("Failed to write chunk: {}", e))?;

    Ok(part_path.to_string_lossy().to_string())
}

pub fn finalize_download(
    dest_dir: &str,
    filename: &str,
    expected_blake3: &str,
) -> Result<String, String> {
    let dir = Path::new(dest_dir);
    let rel = sanitize_path(filename);
    let part_path = part_path(dir, &rel);

    if !part_path.exists() {
        return Err("Partial download file not found".to_string());
    }

    if !expected_blake3.is_empty() {
        let mut file = File::open(&part_path).map_err(|e| format!("Failed to open part: {}", e))?;
        let mut hasher = blake3::Hasher::new();
        std::io::copy(&mut file, &mut hasher).map_err(|e| format!("Hash error: {}", e))?;
        let actual = hasher.finalize().to_hex().to_string();
        if actual != expected_blake3 {
            return Err(format!(
                "BLAKE3 mismatch: expected {}, got {}",
                &expected_blake3[..12.min(expected_blake3.len())],
                &actual[..12.min(actual.len())]
            ));
        }
    }

    let mut final_path = dir.join(&rel);
    if final_path.exists() {
        let stem = rel
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("file");
        let ext = rel
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let mut counter = 1u32;
        loop {
            let candidate = if ext.is_empty() {
                format!("{} ({})", stem, counter)
            } else {
                format!("{} ({}).{}", stem, counter, ext)
            };
            let p = final_path.with_file_name(candidate);
            if !p.exists() {
                final_path = p;
                break;
            }
            counter += 1;
        }
    }

    fs::rename(&part_path, &final_path)
        .map_err(|e| format!("Failed to rename completed download: {}", e))?;

    Ok(final_path.to_string_lossy().to_string())
}

pub fn cancel_download_part(dest_dir: &str, filename: &str) -> Result<(), String> {
    let dir = Path::new(dest_dir);
    let part_path = part_path(dir, &sanitize_path(filename));
    if part_path.exists() {
        fs::remove_file(&part_path).map_err(|e| format!("Failed to remove part file: {}", e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peer_paths_stay_inside_download_dir() {
        for (input, want) in [
            ("Artist/Album/cover.jpg", "Artist/Album/cover.jpg"),
            ("../../x", "x"),
            ("..\\.. \\x", "x"),
            ("/etc/passwd", "etc/passwd"),
            ("C:\\Windows\\a.dll", "C_/Windows/a.dll"),
            ("a/.../b", "a/b"),
            ("..", "download.bin"),
        ] {
            assert_eq!(sanitize_path(input), want.split('/').collect::<PathBuf>(), "{input}");
        }
    }

    #[test]
    fn percent_decode_matches_encode_uri_component() {
        // encodeURIComponent('{"filename":"Björk/Jóga 100%.flac"}')
        let enc = "%7B%22filename%22%3A%22Bj%C3%B6rk%2FJ%C3%B3ga%20100%25.flac%22%7D";
        assert_eq!(String::from_utf8(percent_decode(enc)).unwrap(), r#"{"filename":"Björk/Jóga 100%.flac"}"#);
        assert_eq!(percent_decode("50%"), b"50%");
        assert_eq!(percent_decode("%zz%4"), b"%zz%4");
    }
}
