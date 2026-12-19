# 🍄 Spore

> **Sovereign P2P Music & File Digging for Freenet**

[![Tauri](https://img.shields.io/badge/Tauri-v2-blue.svg?logo=tauri)](https://tauri.app)
[![Rust](https://img.shields.io/badge/Rust-1.99+-orange.svg?logo=rust)](https://www.rust-lang.org)
[![React](https://img.shields.io/badge/React-19-61dafb.svg?logo=react)](https://react.dev)
[![Freenet](https://img.shields.io/badge/Network-Freenet-22c55e.svg)](https://freenet.org)
[![Hashing](https://img.shields.io/badge/Hashing-BLAKE3-blueviolet.svg)](https://github.com/BLAKE3-team/BLAKE3)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**Spore** is a sovereign, lightweight desktop application inspired by the spirit of **Soulseek** and **eMule**, designed from the ground up for underground crate digging, decentralized file sharing, and local audio streaming on the **Freenet** peer-to-peer network.

---

## 🏁 Quick Start (no build needed)

Two pieces: a **Freenet node** running on your computer, and the **Spore app**. Spore talks to the node at `127.0.0.1:7509`.

### 1. Install and start the Freenet node

**Linux / macOS** (terminal):

```bash
curl -fsSL https://freenet.org/install.sh | sh
```

**Windows** (PowerShell):

```powershell
irm https://freenet.org/install.ps1 | iex
```

The installer puts `freenet` in your user folder and offers to run it as a service, so it starts with the computer and updates itself. Say yes. If you skipped the service, start the node by hand and leave the terminal open:

```bash
freenet network
```

Check it is up: open <http://127.0.0.1:7509/> in a browser, you should see the Freenet dashboard. Installer details and other options: [freenet.org](https://freenet.org/).

### 2. Download Spore

Grab the file for your system from the [Releases page](https://github.com/scobru/spore/releases) (pick the newest release that has files attached):

| System | File |
|---|---|
| Windows x64 | `Spore_<version>_x64-setup.exe` (or `.msi`) |
| macOS Apple Silicon | `Spore_<version>_aarch64.dmg` |
| Linux x64 | `Spore_<version>_amd64.AppImage`, `.deb` (Debian/Ubuntu) or `.rpm` (Fedora) |

- **Windows**: run the installer. If SmartScreen warns about an unknown publisher, click *More info → Run anyway*.
- **macOS**: open the `.dmg` and drag Spore to Applications. The app is not notarized: if macOS says it is damaged or cannot be opened, run `xattr -dr com.apple.quarantine /Applications/Spore.app` once.
- **Linux**: `chmod +x Spore_*.AppImage && ./Spore_*.AppImage`, or `sudo apt install ./Spore_*_amd64.deb`.

### 3. First run

1. Start the Freenet node first, then Spore. The network indicator in the app shows whether the node is reachable.
2. **My Shares**: add the music folders you want to share.
3. **Search** to dig through other peers' libraries, **Radio FM** to broadcast or listen, **Chat** for the lobby.

No Freenet node? Spore still works peer to peer through `lp2p:` invites: set **Settings → Network → Connection backend** to **libp2p**. Listeners without Spore can tune in from the browser via [SporeFM](https://sporefm.scobrudot.dev) or the [web listener](https://sporefm.scobrudot.dev/listen/).

---

## ⚡ Why Spore?

Traditional P2P clients either rely on centralized indexing servers (like original Soulseek) or leak network telemetry. Cloud streaming platforms lock users behind subscription paywalls and algorithms.

**Spore restores digital sovereignty:**
- **Zero Central Servers**: Catalogs and manifests are published onto cryptographic Freenet state contracts.
- **Ultra-Fast Native Engine**: Powered by Rust, reading audio tags and generating BLAKE3 hashes for thousands of tracks in seconds.
- **Featherweight Footprint**: Built with **Tauri v2** (~15 MB binary, ~40 MB idle RAM vs. Electron's 300+ MB).
- **Focused, Clean Experience**: Stripped of bloat, ads, and noisy chat channels. Built purely for **Search, Transfers, Shares, and Listening**.

---

## 🎯 Core Features

### 1. 🔍 High-Density Search (Soulseek Style)
- Multi-column data view: **Title, Artist, Album, Format, Bitrate, Duration, File Size, Peer, Free Slots, and Speed**.
- Live filters for formats: `ALL`, `FLAC`, `MP3`, `WAV`, `EXTRAS` (artwork, booklets, cue logs).
- Instant search across connected peer libraries and locally indexed files.
- Double-click to queue downloads immediately.

### 2. ⚡ Sovereign Transfer Engine
- **Dedicated Queues**: Real-time tracking of active **Downloads** and **Uploads (Seeding)**.
- **Direct Transfer**: Files stream peer to peer in chunks over a WebRTC DataChannel (or libp2p-rtc in libp2p mode).
- **Granular Controls**: Pause, resume, cancel, and clear completed transfers with one click.
- **Persistent Recovery**: Pauses automatically when a peer goes offline and resumes seamlessly when they reconnect.

### 3. 📁 High-Performance Local Shares
- **Rust Multi-Thread Scanner**: Scans deep folder trees (`walkdir`) and parses metadata using `lofty` without blocking the UI.
- **BLAKE3 Content Addressing**: Cryptographically hashes files for tamper-proof verification and chunk mapping.
- **Freenet Manifest Publisher**: Compresses and announces your library onto Freenet contracts so peers can discover your shared music.

### 4. 👥 Peer Folder Explorer (Browse Shares)
- Right-click or inspect any peer to view their full shared album folder hierarchy.
- **One-Click Album Download**: Batch queue an entire album or select individual tracks.

### 5. 📻 Spore Radio FM (Live Audio Broadcast Station)
- **1-Click Freenet Broadcast**: Click **Start Broadcast** to publish your station room to the local Freenet node (`127.0.0.1:7509`) via the `spore-radio-contract` WASM contract and automatically copy your `spore:radio:<roomId>` link.
- **Zero-Copy-Paste Listener Flow**: Friends paste the `spore:radio:<roomId>` link into **Radio FM → Listen** and click **Listen** — WebRTC SDP offer/answer negotiation happens automatically over Freenet, then audio streams peer-to-peer.
- **Live Station & Track Updates**: Station metadata (`station_name`, `genre`, `dj_name`, `now_playing`, `live`) updates on Freenet as tracks change, and marks the room offline on stop.
- **Radica Live Cards**: Compatible with `spore:radio:<roomId>` links in Radica.
- **Open links in Spore**: Spore registers the `spore:` link type, so clicking **Tune In on Spore** in Radica (or any `spore:radio:<roomId>` link) opens Spore on the Radio → Listen tab with the link filled in. A running Spore gets the link instead of a second copy starting.
- **List on SporeFM**: opt-in, next to *List in #lobby*. While live, Spore announces the station every 30s to the SporeFM hub (`https://sporefm.scobrudot.dev`, override with `localStorage.spore_hub_url`) with its `spore:radio:` link and, in libp2p mode, its `lp2p:` invite, so people without Spore or a Freenet node can find it and listen in the browser. Unticking or stopping unlists it; a crash drops off after the hub's timeout.
- **Manual WebRTC Fallback**: Optional collapsed fallback for LAN/direct SDP exchange without a Freenet node.
- **Browser Listener**: `listen/` is a standalone web page that tunes in to a libp2p-mode broadcast without installing Spore. It runs a libp2p-rtc node in the page (the published [`@libp2p-rtc/web`](https://free-network.github.io/libp2p-rtc/sdk/) SDK) and decodes Opus with WebCodecs. Paste the station's `lp2p:` invite (Broadcast → Advanced → Generate Invite Code: one code for any number of listeners), or link to it as `…/listen/#lp2p:…`. `npm run dev:listen` serves it on port 1620; `npm run build:listen` builds a static site into `dist-listen/`. It is hosted at <https://sporefm.scobrudot.dev/listen/>.
- **DJ Mic Talkover (Playlist mode)**: Arm a microphone right inside **Radio FM → Broadcast** and speak over the playing playlist using **Hold to Talk (T)** or **Mic On Air** latch. Music ducks smoothly both on air and locally, with configurable **Music Bed** level, **Mic Gain**, **Voice FX** (echo cancellation / noise suppression), VU meter, and a live `DJ ON MIC` badge for listeners.
- **Live Liner Notes & Folder Episodes**:
  - **Stream track & folder notes live** over libp2p `/spore/radio/2` (desktop + browser listener) and WebRTC (`radio-meta` DataChannel) without changing the Freenet room contract. Listeners see a collapsible **Liner Notes** card with Track / Album tabs, safe auto-linked URLs, and a 20-track **Session Tracklist & Notes** history.
  - **Write notes inside Spore**: edit directly from **Radio FM → Broadcast → Liner Notes** (Track or Folder/Playlist tab) or in **Shares → Edit (pencil)**. Spore writes a sidecar `.description` file next to the audio without altering audio bytes or BLAKE3 hashes.
  - **Sidecar file conventions (yt-dlp compatible)**:
    - Per-track: `<track-stem>.description` (or `.txt`, `.nfo`, `.md`), falling back to embedded ID3/Vorbis `Description`/`Comment` tags.
    - Per-folder / playlist: `_descrizione playlist.description`, `_description.description`, `playlist.description`, `album.description`, `description.txt`, `notes.txt`, `readme.txt`, `readme.md`, `info.nfo`, or any unmatched `*.description` / `*.nfo` in the folder. Tiny files (< 4 visible chars) are skipped automatically.
  - **Folder queue picker**: choose an album/genre subfolder in Broadcast Queue and click **Load** or **+ Add** (sorted naturally by filename so `001`–`009` play in order).

### 6. 🎵 Integrated Hi-Fi Audio Player
- Docked bottom bar with waveform scrubbing, time remaining, volume control, and codec badge (`FLAC 24-bit`, `MP3 320k`).
- Native streaming of local files directly from disk via Tauri's secured **Asset Protocol**.

### 7. ✏️ Native Tag Editor (ID3 / Vorbis)
- In-place metadata editing powered by Rust `lofty`: rename Title, Artist, Album, Genre, and Year directly on disk.
- Instant BLAKE3 rehashing upon saving to guarantee content-addressing integrity across peers.

---

## 🎼 Curated Scope: Music & Release Extras Only

To prevent malware injection, trojans (`.exe`, `.scr`, `.bat`), and junk bloat that plagued legacy P2P networks, Spore enforces a strict **Music & Release Extras Only** policy:

* **🎶 Lossless & Hi-Fi Audio:** `.flac`, `.wav`, `.aiff`, `.m4a` (ALAC/AAC), `.ogg` (Vorbis), `.opus`, `.mp3`.
* **🖼️ Cover Art & Packaging:** `.jpg`, `.jpeg`, `.png`, `.webp`.
* **📖 Booklets, Liner Notes & Zines:** `.pdf`, `.txt`, `.nfo`.
* **💿 Accurate Rip Logs & Track Sheets:** `.cue`, `.log` (EAC / Whipper rip verification).
* 🚫 **All Executables & Arbitrary Binaries Blocked:** Spore completely rejects and ignores executable binaries, installers, and system scripts.

---

## 🏗️ Architecture & Technology Stack

| Layer | Technologies |
| :--- | :--- |
| **Desktop Shell** | [Tauri v2](https://tauri.app) (Rust core + WebView2 / WebKit) |
| **Audio & Metadata (Rust)** | [`lofty`](https://crates.io/crates/lofty) (ID3, Vorbis, FLAC parser), [`walkdir`](https://crates.io/crates/walkdir) |
| **Cryptography & Hashing** | [`blake3`](https://crates.io/crates/blake3) (256-bit SIMD accelerated hashing) |
| **Frontend Framework** | React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons |
| **P2P Directory & Consensus**| [Freenet](https://freenet.org) (Node RPC at `127.0.0.1:7509`, WASM contracts) |
| **Data Transfer Engine** | Direct P2P over WebRTC, or libp2p-rtc (relays, Tor) in libp2p mode |

---

## 🔒 Privacy & Network Model

- **Direct P2P (default):** downloads and radio connect peers directly over WebRTC (Google's public STUN server helps find a route), so the peers you talk to see your IP address. A system VPN (Mullvad, ProtonVPN, WireGuard…) hides it behind the VPN's address.
- **libp2p backend (experimental, Settings → Network):** reaches peers directly, through relays or over Tor. Its **Onion-only** mode uses a Tor-only identity, so peers and the directory never see your IP; it is slower, and the peer ID changes at every start.
- **What goes through Freenet:** the shares directory (who is online and what they share), the lobby and radio room signalling. File contents and audio do not.

For a deep dive into the internal design, see [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 🛠️ Building from Source

Only needed to hack on Spore. To just use it, see [Quick Start](#-quick-start-no-build-needed).

### Prerequisites
- [Node.js](https://nodejs.org/) (v20+ recommended)
- [Rust](https://www.rust-lang.org/tools/install) (1.80+ or latest stable)
- C++ Build Tools (Visual Studio Build Tools on Windows)

### Installation & Development

```bash
# 1. Clone repository
git clone https://github.com/scobru/spore.git
cd spore

# 2. Install dependencies
npm install

# 3. Launch Spore in desktop development mode (Tauri)
npm run tauri dev
```

### Production Build & Multi-Platform Packaging

Spore provides automated local build scripts and a GitHub Actions matrix workflow to build and package releases across all major desktop operating systems:

#### 1. Local Build Scripts (with SHA256 Checksums)

- **Windows** (PowerShell):
  ```powershell
  .\scripts\build-release.ps1
  ```
  Produces `.exe` (NSIS installer) and `.msi` inside `release/` alongside `SHA256SUMS.txt`.

- **Linux & macOS** (Bash):
  ```bash
  chmod +x ./scripts/build-release.sh
  ./scripts/build-release.sh
  ```
  Produces `.AppImage` / `.deb` (on Linux) or `.dmg` (on macOS) inside `release/`.

- **Or via npm:**
  ```bash
  npm run build:app
  ```

#### 2. Automated Multi-Platform CI/CD (GitHub Actions)

Pushing a version tag automatically compiles, signs, and attaches installers for all platforms to a GitHub Release:

```bash
git tag v0.1.0
git push origin v0.1.0
```

The workflow in `.github/workflows/release.yml` builds:
- **Windows x64**: `Spore_x64-setup.exe` & `Spore_x64.msi`
- **macOS Apple Silicon**: `Spore_aarch64.dmg`
- **Linux x64**: `spore_amd64.AppImage` & `spore_amd64.deb`

---

## 🗺️ Project Structure

```
spore/
├── src-tauri/                       # Native Rust Backend
│   ├── Cargo.toml                   # Rust crates: lofty, blake3, walkdir, tauri
│   ├── tauri.conf.json              # Window settings, permissions & Asset Protocol scope
│   ├── capabilities/
│   │   └── default.json             # Tauri v2 security capabilities
│   └── src/
│       ├── main.rs                  # Application binary entry point
│       ├── lib.rs                   # Tauri command registration
│       └── scanner.rs               # Multi-threaded audio metadata & hashing engine
│
├── src/                             # Modern React 19 Frontend
│   ├── App.tsx                      # Root shell, state store & tab coordinator
│   ├── App.css                      # Tailwind v4 setup & dark mode rules
│   ├── types.ts                     # TypeScript definitions (Track, SearchResult, TransferItem)
│   └── components/
│       ├── SearchView.tsx           # High-density search table with format filters
│       ├── TransfersView.tsx        # Download and Upload queue manager
│       ├── MySharesView.tsx         # Local folder scanner and catalog publisher
│       ├── AudioPlayerBar.tsx       # Bottom audio player dock with native asset playback
│       └── BrowseSharesModal.tsx    # Peer folder explorer and album downloader
│
├── index.html                       # HTML5 container with dark theme
├── vite.config.ts                   # Vite bundler configuration
└── package.json                     # Dependencies & build scripts
```

---

## 🌐 Landing Page

Spore includes a 100% self-contained, zero-external-CDN landing page in [`docs/`](./docs):

- **Local Preview**:
  ```bash
  npm run preview:landing
  # Or simply open docs/index.html in any browser
  ```

- **Publish to Freenet (Decentralized Web dApp)**:
  ```bash
  npm run publish:freenet
  # Or: freenet publish --contract-type webapp docs/
  ```

- **On the web**: [SporeFM](https://github.com/scobru/sporefm) builds this landing page and the browser listener from `main` and serves them at <https://sporefm.scobrudot.dev/spore/> and <https://sporefm.scobrudot.dev/listen/>. They update when the SporeFM image is rebuilt.

---

## ⚖️ Content Policy & Copyright Notice

> [!IMPORTANT]
> **Spore is strictly intended for sharing non-copyright-infringing, royalty-free, and legally authorized content.**

Spore is built as a decentralized, neutral communication protocol and file management client. In alignment with open culture and legal compliance:

- **Permitted & Encouraged Content**:
  - **Public Domain Works**: Historical audio, archival recordings, and media whose copyright has expired or was dedicated to the public domain.
  - **Creative Commons & Open Licenses**: Music, samples, and audio published under permissive licenses (e.g., CC0, CC-BY, CC-SA).
  - **Independent & Self-Produced Audio**: Original music, field recordings, sample packs, synthesizer patches, and productions shared directly by their creators.
  - **Authorized Live Recordings**: Live bootlegs, DJ mixes, and tape recordings distributed with the consent of the respective artists and labels.
- **Prohibited Use**:
  - **Do NOT** use Spore to index, distribute, or download commercial copyrighted music, proprietary digital assets, or media protected by copyright without the explicit permission or license of the rights holder.
- **User Responsibility**:
  - Spore operates over a serverless peer-to-peer network with no central authority, indexing server, or content gatekeeper. Each user bears sole and exclusive legal responsibility for the material they decide to index, announce, upload, or download.
  - The creators and maintainers of Spore do not endorse, encourage, or tolerate copyright infringement.

---

## 📄 License

Released under the [MIT License](LICENSE).
Created with 🌱 by the decentralized community.
