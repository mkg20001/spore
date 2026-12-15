# 🍄 Spore — Architecture & Technical Specifications

This document outlines the internal architecture, network mechanics, and design principles behind **Spore**.

---

## 1. High-Level Architecture Overview

Spore uses a dual-engine architecture: a high-performance **Rust native backend** for file I/O, audio tag parsing, and cryptographic hashing, coupled with a reactive **React 19 / TypeScript frontend** encapsulated within **Tauri v2**.

```
+--------------------------------------------------------------------------+
|                               TAURI SHELL                                |
|                                                                          |
|  +--------------------------------------------------------------------+  |
|  |                     FRONTEND (React 19 / Vite)                     |  |
|  |                                                                    |  |
|  |  [ Search Tab ]      [ Transfers Queue ]       [ Shares Manager ]  |  |
|  |                                                                    |  |
|  |  +--------------------------------------------------------------+  |  |
|  |  |                Docked Audio Player (HTML5 / Audio)           |  |  |
|  |  +--------------------------------------------------------------+  |  |
|  +-----------------------------------▲--------------------------------+  |
|                                      │                                   |
|                Tauri IPC Invocation  │  Asset Protocol Stream            |
|                (invoke<T>)           │  (asset:// / http://asset...)     |
|                                      │                                   |
|  +-----------------------------------▼--------------------------------+  |
|  |                      RUST BACKEND (src-tauri)                      |  |
|  |                                                                    |  |
|  |  * scanner.rs       Recursive directory traversal via `walkdir`    |  |
|  |  * lofty            Instant ID3/FLAC/Vorbis audio tag extraction   |  |
|  |  * blake3           SIMD-accelerated 256-bit chunk hashing         |  |
|  |  * Asset Protocol   Streaming local audio files with HTTP range    |  |
|  +--------------------------------------------------------------------+  |
+--------------------------------------▲-----------------------------------+
                                       │
                    Local RPC / WebSocket (Port 7509)
                                       │
+--------------------------------------▼-----------------------------------+
|                         LOCAL FREENET DAEMON                             |
|                                                                          |
|  * Decentralized State Contracts (Join-semilattice merges)               |
|  * User Library Manifests (Content-addressed catalog)                    |
|  * Reed-Solomon Blob Storage (`freenet-blob`)                             |
+--------------------------------------------------------------------------+
```

---

## 2. Native Rust Engine (`src-tauri/`)

### 2.1 File Traversal and Metadata Parsing (`scanner.rs`)
Traditional JavaScript file system traversal suffers from node-gyp native overhead and heavy garbage collection when scanning folders containing tens of thousands of tracks.

Spore executes all file discovery in compiled Rust:
- **`walkdir`**: Traverses directory trees with link-following and directory recursion.
- **`lofty`**: High-performance audio tagging crate supporting:
  - Lossless: **FLAC**, **WAV**, **AIFF**.
  - Compressed: **MP3**, **OGG (Vorbis)**, **OPUS**, **M4A (AAC)**.
  - Extracts title, artist, album, genre, recording year, audio duration (in seconds), bitrate, and sample rate.
- **`blake3`**: Hashes file contents with tree hashing, generating a cryptographic finger-print at disk read speeds (over 1 GB/s per core).

```rust
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TrackMetadata {
    pub path: String,
    pub filename: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub genre: String,
    pub year: Option<u32>,
    pub duration_secs: u64,
    pub bitrate_kbps: Option<u32>,
    pub sample_rate: Option<u32>,
    pub format: String,
    pub size_bytes: u64,
    pub blake3_hash: String,
}
```

### 2.2 Tauri Commands Exposed to Frontend
1. **`scan_music_folder(folder_path: String) -> Result<Vec<TrackMetadata>, String>`**
   Scans the directory provided, extracts all audio metadata, and returns an array of typed tracks to the frontend in a single IPC call.
2. **`compute_file_hash(file_path: String) -> Result<String, String>`**
   Computes the BLAKE3 hash for an individual file on disk.

---

## 3. Local Audio Streaming & The Asset Protocol

Loading and playing local media files (`D:\Music\song.mp3`) in a browser sandbox is restricted by browser security policies.

### 3.1 The Asset Protocol Pipeline
To stream audio directly without loading entire multi-megabyte files into memory or converting them to Base64, Spore uses Tauri's **Asset Protocol**:
1. When a user clicks **Play**, the frontend converts the local path using `convertFileSrc(track.path)`:
   ```typescript
   import { convertFileSrc } from '@tauri-apps/api/core';
   const assetUrl = convertFileSrc(track.path);
   // Produces: http://asset.localhost/D%3A%2FMusic%2Fsong.mp3
   ```
2. The HTML5 `<audio>` element requests this URL.
3. The native Tauri process intercepts the request, verifies that the path matches the permitted scope in `tauri.conf.json`:
   ```json
   "security": {
     "assetProtocol": {
       "enable": true,
       "scope": ["**", "**/*"]
     }
   }
   ```
4. Tauri streams the audio stream with standard HTTP Range requests (`206 Partial Content`), allowing smooth scrubbing and instant seeking across tracks.

---

## 4. Freenet Integration & Data Transfer

Spore separates **Catalog Discovery** from **Data Transfer** to maintain high speed while leveraging Freenet's decentralized guarantees.

### 4.1 Catalog Discovery (Freenet Contracts)
- A user's shared library is represented as a **Compressed Manifest**:
  - Contains artist, album, track names, bitrate, duration, file size, and the file's root BLAKE3 hash.
- This manifest is published onto a Freenet contract associated with the user's cryptographic identity (`@pubkey...`).
- Connected peers query Freenet contracts to perform keyword searches across all announced catalogs.

### 4.2 Data Transfer Options

#### Mode A: Direct P2P Streaming (WebRTC / Freehole Engine)
- **Signaling**: Peer connection handshake (SDP Offer/Answer and ICE candidates) is exchanged via Freenet state contracts or the ZEN signaling protocol (~2 KB payload).
- **Data Transfer**: Once connected, files are streamed directly over a binary `RTCDataChannel` in 64 KB chunks.
- **Zero Database Overhead**: Raw audio files travel over UDP wire-speed without entering Freenet contract state.
- **Privacy Note**: To mask IP addresses in this mode, users simply run a system-wide VPN.

#### Mode B: Native Decentralized Blob Storage (`freenet-blob`)
- Powered by `freenet-blob`:
  - Files are partitioned into 256 KB shards.
  - Generates parity shards using a **Galois Field $\text{GF}(2^8)$ Reed-Solomon** matrix ($K$-of-$N$ encoding).
  - Shards are distributed across Freenet nodes under `blake3(chunk)` keys.
  - **Self-Healing**: If nodes go offline, any client can reconstruct the missing shards and republish them with `repairBlob()`.
  - **100% Anonymous**: IP addresses are never revealed between peers.

#### Mode C: libp2p (opt-in, `src/lib/libp2p.ts` + `src-tauri/src/libp2p_link.rs`)
- Built on [libp2p-rtc](https://github.com/free-network/libp2p-rtc): direct connections, NAT hole punching, relays metered by signed byte receipts (repayable with proof-of-work), and a Tor fallback with an onion-only privacy mode.
- **Discovery**: each peer's directory entry (`PeerInfo.libp2p` in `p2p-contract`) carries its libp2p PeerId and addresses; peers dial each other directly, with no offer/answer round trip. Peers without libp2p info are reached over WebRTC.
- **Radio**: invites are `lp2p:<PeerId+addrs>` and need no answer code; audio is Opus, published once through a relay that copies it to every listener (a libp2p-rtc replicator stream, whose ticket the invite carries), with a channel from each listener to the broadcaster as the fallback. One invite serves the whole station: each listener tunes in with a ticket it makes up. The broadcaster knows listeners by PeerId, from their channel and, on relays that say so, from the relay's `subscribed`/`unsubscribed` events. Over Freenet the broadcaster still answers each join with that invite, but a listener uses any invite already in the room instead of waiting. Radio messages (`/spore/radio/2`, and the relayed stream) start with a type byte: `0x00` then one Opus packet, `0x80` then station metadata as JSON (`station_name`, `genre`, `dj_name`, `now_playing`). The metadata is the relayed stream's header, which relays send each new listener first and current ones when it changes; direct listeners get it after their ticket and on change. Invites say `v: 2` and carry the stream's ticket as `stream2`, so older Spore, which reads only `stream`, tunes in directly on `/spore/radio/1` and gets bare Opus.

### 4.2.1 Contract upgrades (signed pointer)
- A Freenet contract key is `BLAKE3(code_hash ‖ params)`, so changing `p2p-contract` re-keys the directory. Clients find the current build through an author-signed **pointer contract** (freenet-core#5194; wire format from freenet-migrate's `contracts/pointer-contract`, reimplemented, not linked): `src/lib/contractPointer.ts` resolves it, `src-tauri/src/contract_pointer.rs` verifies records, and an anti-rollback floor (seeded with the bundled build) stops peers from serving an older one.
- **Releasing a changed contract**: rebuild `src/wasm/p2p_contract.wasm`, bump `BUNDLED_POINTER_VERSION` in `contractPointer.ts`, and publish the same version with the offline signing key: `node scripts/pointer.mjs publish --version N`. Clients on older builds then follow the pointer for reads and updates (creating a missing contract needs the new code, so they're asked to update).

### 4.3 Spore Radio (`radio-contract` + WebRTC)
- **Contract (`radio-contract/src/lib.rs` -> `src/wasm/radio_contract.wasm`)**: Keyed by UTF-8 `roomId` (e.g. `sp-...`). Holds `StationInfo` (`station_name`, `genre`, `dj_name`, `now_playing`, `live`, `ts`) and a bounded map of up to 16 `SignalEntry` records (`listener_id`, `joined_at`, `offer`, `answer`, `ts`) with a monotonic lattice merge (`join -> offer -> answer`).
- **Broadcaster (`FreenetRadioBroadcaster` in `src/lib/freenetRadio.ts`)**: Publishes/subscribes to the room contract over `ws://127.0.0.1:7509/v1/contract/command`, automatically creates WebRTC offers (`createRadioOffer`) for joining listeners, and completes handshakes when answers arrive.
- **Listener (`FreenetRadioListener` in `src/lib/freenetRadio.ts`)**: Joins by `spore:radio:<roomId>`, posts a `SignalEntry`, automatically answers the broadcaster's offer (`joinRadioOffer`), and plays the incoming peer-to-peer `MediaStream` in `<audio>`.

### 4.4 Lobby (`lobby-contract` + `ChatView`)
- **Contract (`lobby-contract/src/lib.rs` -> `src/wasm/lobby_contract.wasm`)**: One global instance keyed by `spore-lobby-v1`. Holds immutable `ChatMessage`s (newest 200 kept, text <= 500 bytes) and one `PublicStation` per peer (newest `ts` wins; empty `link` = off air). Separate from the directory contract so changing it never re-keys the directory.
- **Client (`lobby` in `src/lib/freenetLobby.ts`)**: Shared singleton; subscribes on first use, polls every 10s, reconnects on drop. The Chat tab shows messages and live stations (`ts` < 2 min); RadioView's "List in #lobby" re-publishes the `spore:radio:` link every 30s while broadcasting.
- **No authentication**: anyone can post under any nick; treat it like an open IRC channel.

---

## 5. Security Model

1. **Content Security Policy (CSP):**
   Explicitly configured in `tauri.conf.json` to allow local asset streaming while preventing unauthorized outbound network calls:
   ```json
   "csp": "default-src 'self' 'unsafe-inline'; media-src 'self' asset: http://asset.localhost https://asset.localhost blob: data:; img-src 'self' asset: http://asset.localhost https://asset.localhost blob: data:;"
   ```
2. **Read-Only Scanner Scope:**
   The scanner in `scanner.rs` strictly performs read operations (`File::open`) during directory inspection. It never modifies, renames, or writes to shared source files.
3. **End-to-End Cryptography:**
   Transfers negotiated via Freehole use **AES-256-GCM** authenticated encryption with ephemeral keys.

---

## 6. Content Policy & Copyright Compliance Architecture

Spore is architected strictly as an open, neutral, decentralized protocol designed for lawful file sharing and independent cultural archiving.

### 6.1 Authorized Content Scope
Spore is built to exchange and index:
- **Public Domain Audio:** Archival recordings, historic musical works, audiobooks, and historical audio documents whose statutory copyright term has expired or which have been dedicated to the public domain.
- **Permissively Licensed Works (Creative Commons):** Works released under CC0, CC-BY, CC-BY-SA, or open audio licenses.
- **Creator-Distributed Media:** Original productions, sample libraries, modular synthesizer recordings, field recordings, and tracks published directly by artists, bands, or labels seeking sovereign distribution without middleman platforms.
- **Authorized Bootlegs & Field Tapes:** Live performance recordings, community DJ sets, and demos shared in accordance with artist permissions.

### 6.2 Strict Prohibition of Infringing Material
Spore must **not** be used for the unauthorized reproduction, distribution, or acquisition of copyrighted music, commercial discographies, proprietary software, or any materials protected by copyright law without the explicit permission or license from the rights holder.

### 6.3 Decentralized Architecture & User Responsibility
- **No Central Index or Gatekeeper:** Spore does not run any central servers, cloud indexing databases, or hosted file clusters. Content discovery is conducted purely over distributed Freenet state contracts and peer-to-peer announcements.
- **Sovereign User Liability:** Each network participant maintains full autonomy and sole legal responsibility for the directories they index, announce, upload, or download.
- **Developer Stance:** The maintainers, authors, and contributors of Spore do not host, curate, or endorse any user-transferred content and strictly disclaim liability for any unlawful or infringing use of the software.
