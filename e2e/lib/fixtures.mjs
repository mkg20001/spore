// Test music: WAV files of pure tones with RIFF INFO tags (lofty reads them), so a listener can tell which track it
// hears by its frequency, and a download can be checked byte for byte.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const RATE = 44_100;

function infoChunk(tags) {
  const parts = Object.entries(tags)
    .filter(([, v]) => v)
    .map(([id, v]) => {
      const text = Buffer.from(`${v}\0`, "utf8");
      const pad = text.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
      const head = Buffer.alloc(8);
      head.write(id, 0, "ascii");
      head.writeUInt32LE(text.length, 4);
      return Buffer.concat([head, text, pad]);
    });
  const body = Buffer.concat([Buffer.from("INFO", "ascii"), ...parts]);
  const head = Buffer.alloc(8);
  head.write("LIST", 0, "ascii");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** A stereo 16-bit WAV of a `freq` Hz sine at half scale, `seconds` long, tagged. */
export function toneWav({ freq, seconds = 60, title, artist = "Spore E2E", album = "Test Tones", genre = "Test" }) {
  const frames = Math.round(RATE * seconds);
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * freq * i) / RATE) * 16_384);
    data.writeInt16LE(v, i * 4);
    data.writeInt16LE(v, i * 4 + 2);
  }
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8); // PCM
  fmt.writeUInt16LE(2, 10);
  fmt.writeUInt32LE(RATE, 12);
  fmt.writeUInt32LE(RATE * 4, 16);
  fmt.writeUInt16LE(4, 20);
  fmt.writeUInt16LE(16, 22);
  const info = infoChunk({ INAM: title, IART: artist, IPRD: album, IGNR: genre });
  const dataHead = Buffer.alloc(8);
  dataHead.write("data", 0, "ascii");
  dataHead.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from("WAVE", "ascii"), fmt, info, dataHead, data]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

/** The tracks every instance's music folder gets: distinct tones, titles and folders. */
export const TRACKS = [
  { file: path.join("Tones A", "a440.wav"), freq: 440, title: "Concert Pitch 440" },
  { file: path.join("Tones A", "a660.wav"), freq: 660, title: "Fifth Above 660" },
  { file: path.join("Tones B", "a880.wav"), freq: 880, title: "Octave 880" },
];

/** Writes `TRACKS` (titles prefixed with `owner`) under `dir`; returns them with their path and sha256. */
export function writeMusic(dir, owner, { seconds = 60 } = {}) {
  return TRACKS.map((t) => {
    const file = path.join(dir, t.file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = toneWav({ freq: t.freq, seconds, title: `${owner} ${t.title}`, artist: `DJ ${owner}` });
    fs.writeFileSync(file, bytes);
    return { ...t, title: `${owner} ${t.title}`, path: file, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  });
}
