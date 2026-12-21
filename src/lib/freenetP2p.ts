import {
  ContractContainer,
  ContractKey,
  ContractType,
  DeltaUpdate,
  FreenetWsApi,
  GetRequest,
  PutRequest,
  SubscribeRequest,
  UpdateData,
  UpdateDataType,
  UpdateRequest,
  WasmContractV1,
} from "@freenetorg/freenet-stdlib";
import { ContractCodeT } from "@freenetorg/freenet-stdlib/common";
import { RelatedContractsT } from "@freenetorg/freenet-stdlib/client-request";
import { blake3 } from "@noble/hashes/blake3.js";
import { invoke } from "@tauri-apps/api/core";
import { createPeerConnection, usingLibp2p } from "./rtc";
import { libp2p } from "./libp2p";
import { currentP2pCodeHash, resolveP2pContract } from "./contractPointer";
import { notFuture } from "./clockSkew";
import p2pWasmUrl from "../wasm/p2p_contract.wasm?url";
import { SearchResult, Track, relPath } from "../types";

export const DEFAULT_FREENET_WS_URL = "ws://127.0.0.1:7509/v1/contract/command";
const DIRECTORY_ROOM_ID = "spore-p2p-directory-v1";
/** libp2p channels carry the opener's Spore peer id in their label (checked against the directory). */
const LIBP2P_CHANNEL_PREFIX = "spore-p2p:";
const LIBP2P_REPUBLISH_MS = 5 * 60_000;
/** We refresh our directory entry's `ts` this often while running, so peers can tell we're online. */
const PRESENCE_MS = 2 * 60_000;
/** Peers whose entry is older than this count as offline: search hides their tracks. Leaves room for
 * Freenet propagation, clock skew and libp2p-mode clients that only republish every 5 minutes. */
const ONLINE_WINDOW_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 25_000;
const CHUNK_SIZE = 32 * 1024; // 32 KB per WebRTC DataChannel message
const MAX_BUFFERED_AMOUNT = 512 * 1024; // 512 KB backpressure cap

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
};

const enc = new TextEncoder();
const dec = new TextDecoder();
const asBytes = (b: Uint8Array): number[] => b as unknown as number[];
const toU8 = (s: Uint8Array | number[]): Uint8Array => (s instanceof Uint8Array ? s : new Uint8Array(s));

export interface PeerInfo {
  peer_id: string;
  username: string;
  track_count: number;
  total_bytes: number;
  ts: number;
  /** Where the peer can be reached over libp2p (libp2p mode); absent for WebRTC-only peers. */
  libp2p?: Libp2pInfo;
}

export interface Libp2pInfo {
  libp2p_id: string;
  /** rtc-node's hint (`rtc1.…`), in pieces: the contract caps each entry at MAX_ADDR_LEN. */
  addrs: string[];
}

/** The contract's limits on `addrs`: at most 16 entries of at most 512 characters. */
const LIBP2P_MAX_ADDRS = 16;
const LIBP2P_MAX_ADDR_LEN = 512;
/** Our libp2p info once libp2p mode is up; included whenever we publish our peer entry. */
let ourLibp2p: Libp2pInfo | null = null;

function libp2pEntry(peerId: string, hint: string): Libp2pInfo {
  const pieces = hint.match(new RegExp(`.{1,${LIBP2P_MAX_ADDR_LEN}}`, "g")) ?? [];
  // Too long to publish: peers find us by PeerId alone, just more slowly.
  return { libp2p_id: peerId, addrs: pieces.length <= LIBP2P_MAX_ADDRS ? pieces : [] };
}

/** The hint a directory entry carries, if it's one from rtc-node (older entries list multiaddrs). */
function entryHint(entry: Libp2pInfo): string | undefined {
  const hint = entry.addrs.join("");
  return hint.startsWith("rtc1.") ? hint : undefined;
}

function peerEntry(peerId: string, username: string, shares: Track[], ts: number): PeerInfo {
  const capped = shares.slice(0, 2000);
  return {
    peer_id: peerId,
    username,
    track_count: capped.length,
    total_bytes: capped.reduce((acc, t) => acc + t.size_bytes, 0),
    ts,
    ...(ourLibp2p ? { libp2p: ourLibp2p } : {}),
  };
}

export interface CatalogTrack {
  filename: string;
  title: string;
  artist: string;
  album: string;
  genre: string;
  year?: number;
  duration_secs: number;
  bitrate_kbps?: number;
  sample_rate?: number;
  format: string;
  size_bytes: number;
  blake3_hash: string;
}

export interface PeerCatalog {
  peer_id: string;
  username: string;
  ts: number;
  tracks: CatalogTrack[];
}

export interface P2pSignal {
  signal_id: string;
  from_peer: string;
  to_peer: string;
  created_at: number;
  offer?: string;
  answer?: string;
  ts: number;
}

export interface SporeP2pState {
  peers: Record<string, PeerInfo>;
  signals: Record<string, P2pSignal>;
  catalog?: PeerCatalog;
}

// --- Local identity & config helpers ---

export function getOrCreatePeerId(): string {
  const KEY = "spore_p2p_peer_id";
  try {
    const existing = localStorage.getItem(KEY);
    if (existing && /^[a-zA-Z0-9_-]{6,64}$/.test(existing)) return existing;
    const fresh = `peer-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
    localStorage.setItem(KEY, fresh);
    return fresh;
  } catch {
    return `peer-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function getStoredUsername(): string {
  try {
    return localStorage.getItem("spore_username") || "me_sovereign";
  } catch {
    return "me_sovereign";
  }
}

export function setStoredUsername(name: string): void {
  try {
    localStorage.setItem("spore_username", name.trim() || "me_sovereign");
  } catch {}
}

export function getStoredFreenetUrl(): string {
  try {
    return localStorage.getItem("spore_freenet_ws_url") || DEFAULT_FREENET_WS_URL;
  } catch {
    return DEFAULT_FREENET_WS_URL;
  }
}

export function setStoredFreenetUrl(url: string): void {
  try {
    localStorage.setItem("spore_freenet_ws_url", url.trim() || DEFAULT_FREENET_WS_URL);
  } catch {}
}

// --- Contract WASM & Key helpers ---

function withTimeout<T>(p: Promise<T>, label = "Freenet request"): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), REQUEST_TIMEOUT_MS)),
  ]);
}

const cachedCode = new Map<string, Promise<{ code: Uint8Array; hash: Uint8Array }>>();
function loadContractCode(wasmUrl: string): Promise<{ code: Uint8Array; hash: Uint8Array }> {
  let code = cachedCode.get(wasmUrl);
  if (!code) {
    code = fetch(wasmUrl)
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to load contract ${wasmUrl}: HTTP ${r.status}`);
        return r.arrayBuffer();
      })
      .then((buf) => {
        const code = new Uint8Array(buf);
        return { code, hash: blake3(code) };
      });
    cachedCode.set(wasmUrl, code);
  }
  return code;
}

export function p2pContractKey(roomId: string) {
  return contractKey(p2pWasmUrl, roomId);
}

/** `code` is null when the network uses a newer contract build than the one bundled here. */
async function contractKey(wasmUrl: string, roomId: string): Promise<{
  key: ContractKey;
  code: Uint8Array | null;
  params: Uint8Array;
}> {
  const bundled = await loadContractCode(wasmUrl);
  // The P2P contract's current build comes from its signed pointer (contractPointer.ts).
  const hash = wasmUrl === p2pWasmUrl ? await currentP2pCodeHash(bundled.hash) : bundled.hash;
  const code = hash.every((b, i) => b === bundled.hash[i]) ? bundled.code : null;
  const params = enc.encode(roomId);
  const combined = new Uint8Array(hash.length + params.length);
  combined.set(hash, 0);
  combined.set(params, hash.length);
  const key = new ContractKey(blake3(combined), hash);
  return { key, code, params };
}

function emptyState(): SporeP2pState {
  return { peers: {}, signals: {} };
}

function parseStateBytes(raw?: number[] | Uint8Array | null): SporeP2pState | null {
  if (!raw || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(dec.decode(toU8(raw))) as Partial<SporeP2pState>;
    const now = Date.now();
    const keep = <T>(m: Record<string, T> | undefined, ok: (v: T) => boolean) =>
      Object.fromEntries(Object.entries(m || {}).filter(([, v]) => ok(v)));
    return {
      peers: keep(parsed.peers, (p) => notFuture(p.ts, now)),
      signals: keep(parsed.signals, (sig) => notFuture(sig.ts, now) && notFuture(sig.created_at, now)),
      catalog: parsed.catalog && notFuture(parsed.catalog.ts, now) ? parsed.catalog : undefined,
    };
  } catch {
    return null;
  }
}

type UpdateNotificationLike = {
  key: ContractKey;
  update?: { updateDataType?: number; updateData?: { state?: number[]; delta?: number[] } | null };
};

export async function resolveFreenetWsUrl(wsUrl: string): Promise<string> {
  if (!wsUrl.startsWith("ws://")) return wsUrl;
  try {
    return await invoke<string>("get_freenet_proxy_ws_url", { targetUrl: wsUrl });
  } catch {
    return wsUrl;
  }
}

async function openFreenetSocket(
  wsUrl: string,
  onNotify?: (n: UpdateNotificationLike) => void,
  onDrop?: (err: Error) => void
): Promise<FreenetWsApi> {
  const effectiveUrl = await resolveFreenetWsUrl(wsUrl);
  return withTimeout(
    new Promise<FreenetWsApi>((resolve, reject) => {
      let opened = false;
      const api = new FreenetWsApi(
        new URL(effectiveUrl),
        {
          onContractPut: () => {},
          onContractGet: () => {},
          onContractUpdate: () => {},
          onContractUpdateNotification: (n) => onNotify?.(n as unknown as UpdateNotificationLike),
          onContractNotFound: () => {},
          onDelegateResponse: () => {},
          onErr: (e) => {
            const msg = e?.cause ? String(e.cause) : JSON.stringify(e);
            if (!opened) reject(new Error(`Freenet error: ${msg}`));
          },
          onOpen: () => {
            opened = true;
            // Settle which P2P contract build is current before anyone derives a key over this socket.
            void loadContractCode(p2pWasmUrl).then(
              ({ hash }) => {
                resolveP2pContract(api, hash);
                resolve(api);
              },
              (err) => reject(err)
            );
          },
          onClose: () => {
            const err = new Error(`Freenet node connection closed (${wsUrl})`);
            if (!opened) reject(err);
            else onDrop?.(err);
          },
        },
        ""
      );
    }),
    "Freenet node connection"
  );
}

function closeApi(api: FreenetWsApi | null) {
  if (!api) return;
  try {
    (api as unknown as { ws?: WebSocket }).ws?.close();
  } catch {}
}

async function getRaw(api: FreenetWsApi, key: ContractKey): Promise<Uint8Array | number[] | null> {
  try {
    const res = await withTimeout(api.get(new GetRequest(key, false, false, false)), "Freenet get");
    const raw = (res as { state?: Uint8Array | number[] })?.state;
    return raw && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

async function getOrNull(api: FreenetWsApi, key: ContractKey): Promise<SporeP2pState | null> {
  return parseStateBytes(await getRaw(api, key));
}

async function putOrUpdate(
  api: FreenetWsApi,
  roomId: string,
  deltaState: Partial<SporeP2pState>
): Promise<void> {
  const fullPayload: SporeP2pState = {
    peers: deltaState.peers || {},
    signals: deltaState.signals || {},
    ...(deltaState.catalog ? { catalog: deltaState.catalog } : {}),
  };
  await putOrUpdateBytes(api, p2pWasmUrl, roomId, enc.encode(JSON.stringify(fullPayload)));
}

/** Puts the contract with `bytes` as its state if it doesn't exist yet, else applies them as a delta. */
async function putOrUpdateBytes(api: FreenetWsApi, wasmUrl: string, roomId: string, bytes: Uint8Array): Promise<void> {
  const { key, code, params } = await contractKey(wasmUrl, roomId);
  const existing = await getRaw(api, key);
  if (!existing) {
    if (!code) {
      throw new Error("The network has moved to a newer version of spore's P2P contract; please update spore");
    }
    const contract = new WasmContractV1(
      new ContractCodeT(asBytes(code), asBytes(key.codePart() ?? new Uint8Array())),
      asBytes(params),
      key
    );
    const container = new ContractContainer(ContractType.WasmContractV1, contract);
    await withTimeout(
      api.put(new PutRequest(container, asBytes(bytes), new RelatedContractsT(), false)),
      "Freenet put"
    );
  } else {
    const update = new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(asBytes(bytes)));
    await withTimeout(api.update(new UpdateRequest(key, update)), "Freenet update");
  }
}

// --- Public Catalog & Discovery API ---

export async function publishCatalogToFreenet(
  peerId: string,
  username: string,
  shares: Track[],
  wsUrl = getStoredFreenetUrl()
): Promise<{ publishedTracks: number }> {
  const api = await openFreenetSocket(wsUrl);
  try {
    const ts = Date.now();
    const capped = shares.slice(0, 2000);
    const catalogTracks: CatalogTrack[] = capped.map((t) => ({
      filename: relPath(t),
      title: t.title,
      artist: t.artist,
      album: t.album,
      genre: t.genre,
      ...(t.year !== undefined ? { year: t.year } : {}),
      duration_secs: t.duration_secs,
      ...(t.bitrate_kbps !== undefined ? { bitrate_kbps: t.bitrate_kbps } : {}),
      ...(t.sample_rate !== undefined ? { sample_rate: t.sample_rate } : {}),
      format: t.format,
      size_bytes: t.size_bytes,
      blake3_hash: t.blake3_hash,
    }));

    await putOrUpdate(api, `spore-catalog:${peerId}`, {
      catalog: {
        peer_id: peerId,
        username,
        ts,
        tracks: catalogTracks,
      },
    });

    await putOrUpdate(api, DIRECTORY_ROOM_ID, { peers: { [peerId]: peerEntry(peerId, username, shares, ts) } });

    return { publishedTracks: catalogTracks.length };
  } finally {
    closeApi(api);
  }
}

export async function fetchNetworkCatalogs(
  myPeerId: string,
  wsUrl = getStoredFreenetUrl()
): Promise<{ peers: PeerInfo[]; results: SearchResult[] }> {
  const api = await openFreenetSocket(wsUrl);
  try {
    const { key: dirKey } = await p2pContractKey(DIRECTORY_ROOM_ID);
    const dirState = (await getOrNull(api, dirKey)) || emptyState();
    const now = Date.now();
    const peers = Object.values(dirState.peers)
      .filter((p) => p.peer_id === myPeerId || now - p.ts < ONLINE_WINDOW_MS)
      .sort((a, b) => b.ts - a.ts);

    const results: SearchResult[] = [];
    for (const peer of peers) {
      if (peer.peer_id === myPeerId) continue;
      const { key: catKey } = await p2pContractKey(`spore-catalog:${peer.peer_id}`);
      const catState = await getOrNull(api, catKey);
      const tracks = catState?.catalog?.tracks || [];
      tracks.forEach((ct, i) => {
        const cut = ct.filename.lastIndexOf('/');
        results.push({
          id: `net-${peer.peer_id}-${ct.blake3_hash || i}`,
          peerUser: peer.username,
          peerId: peer.peer_id,
          freeSlots: 4,
          queueLength: 0,
          speedKbps: 5000,
          track: {
            ...ct,
            folder: ct.filename.slice(0, Math.max(cut, 0)),
            filename: ct.filename.slice(cut + 1),
            path: "",
          },
        });
      });
    }

    return { peers, results };
  } finally {
    closeApi(api);
  }
}

// --- Binary framing over WebRTC DataChannel ---
// Header: 64 bytes transferId (UTF-8, null-padded) + 8 bytes Float64LE offset = 72 bytes.

const HEADER_BYTES = 72;

function encodeChunkFrame(transferId: string, offset: number, chunk: Uint8Array): ArrayBuffer {
  const frame = new Uint8Array(HEADER_BYTES + chunk.byteLength);
  const idBytes = enc.encode(transferId);
  frame.set(idBytes.subarray(0, 64), 0);
  const view = new DataView(frame.buffer);
  view.setFloat64(64, offset, true);
  frame.set(chunk, HEADER_BYTES);
  return frame.buffer;
}

function decodeChunkFrame(buf: ArrayBuffer): { transferId: string; offset: number; chunk: Uint8Array } {
  const bytes = new Uint8Array(buf);
  let idEnd = 64;
  for (let i = 0; i < 64; i++) {
    if (bytes[i] === 0) {
      idEnd = i;
      break;
    }
  }
  const transferId = dec.decode(bytes.subarray(0, idEnd));
  const view = new DataView(buf);
  const offset = view.getFloat64(64, true);
  const chunk = bytes.subarray(HEADER_BYTES);
  return { transferId, offset, chunk };
}

function encodeSignal(desc: RTCSessionDescriptionInit): string {
  return btoa(unescape(encodeURIComponent(JSON.stringify(desc))));
}

function decodeSignal(code: string): RTCSessionDescriptionInit {
  return JSON.parse(decodeURIComponent(escape(atob(code.trim()))));
}

function waitIceGatheringComplete(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => pc.iceGatheringState === "complete" && done();
    pc.addEventListener("icegatheringstatechange", check);
    const timer = setTimeout(done, 4000);
  });
}

// --- P2P Node for Seeding & Downloading ---

export interface DownloadCallbacks {
  onProgress: (transferredBytes: number, speedBps: number, etaSecs: number) => void;
  onComplete: (localPath: string) => void;
  /** A failed attempt will be retried after `delayMs`. */
  onRetry: (attempt: number, maxRetries: number, delayMs: number, err: string) => void;
  /** Final failure: retries are exhausted or the error can't be fixed by retrying. */
  onError: (err: string) => void;
}

export const MAX_DOWNLOAD_RETRIES = 3;
const retryDelayMs = (attempt: number) => 2000 * 2 ** (attempt - 1); // 2s, 4s, 8s

export interface UploadEventCallbacks {
  onUploadStart: (transferId: string, peerUser: string, peerId: string, track: Track) => void;
  onUploadProgress: (transferId: string, transferredBytes: number, speedBps: number, etaSecs: number) => void;
  onUploadComplete: (transferId: string) => void;
  onUploadError: (transferId: string, err: string) => void;
}

interface ActiveDownload {
  transferId: string;
  targetPeerId: string;
  track: Track;
  attempt: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  destDir: string;
  receivedBytes: number;
  lastTickTime: number;
  lastTickBytes: number;
  /** Settles when every chunk received so far is on disk. */
  writing: Promise<void>;
  paused: boolean;
  cancelled: boolean;
  callbacks: DownloadCallbacks;
}

export class FreenetP2pNode {
  private api: FreenetWsApi | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private myPeerId = "";
  private wsUrl = DEFAULT_FREENET_WS_URL;
  private getShares: () => Track[] = () => [];
  private uploadCallbacks: UploadEventCallbacks | null = null;

  /** `pc` is the RTCPeerConnection, or for libp2p channels just something that closes the channel. */
  private peerChannels = new Map<string, { pc: { close(): void }; dc: RTCDataChannel }>();
  private libp2pTimer: ReturnType<typeof setInterval> | null = null;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  /** Latest directory state, for looking up peers' libp2p info. */
  private directory: SporeP2pState | null = null;
  private handledIncomingSignals = new Set<string>();
  private pendingOutgoingSignals = new Map<
    string,
    {
      pc: RTCPeerConnection;
      dc: RTCDataChannel;
      resolve: (dc: RTCDataChannel) => void;
      reject: (err: Error) => void;
    }
  >();
  private activeDownloads = new Map<string, ActiveDownload>();
  private cancelledUploads = new Set<string>();

  async start(
    myPeerId: string,
    wsUrl: string,
    getShares: () => Track[],
    uploadCallbacks: UploadEventCallbacks
  ): Promise<void> {
    this.stop();
    this.stopped = false;
    this.myPeerId = myPeerId;
    this.wsUrl = wsUrl;
    this.getShares = getShares;
    this.uploadCallbacks = uploadCallbacks;

    const api = await openFreenetSocket(
      wsUrl,
      (n) => {
        const u = n.update;
        const raw = u?.updateDataType === 2 ? u.updateData?.delta : u?.updateData?.state;
        const st = parseStateBytes(raw);
        if (st) void this.handleDirectoryState(st);
      },
      () => {}
    );
    if (this.stopped) {
      closeApi(api);
      return;
    }
    this.api = api;

    const { key } = await p2pContractKey(DIRECTORY_ROOM_ID);
    const existing = await getOrNull(api, key);
    if (existing) {
      await this.handleDirectoryState(existing);
    }
    try {
      await api.subscribe(new SubscribeRequest(key, undefined));
    } catch {}

    this.pollTimer = setInterval(() => {
      if (!this.api || this.stopped) return;
      void getOrNull(this.api, key).then((st) => {
        if (st) void this.handleDirectoryState(st);
      });
    }, 3000);

    const announce = () => {
      if (!this.api || this.stopped) return;
      const entry = peerEntry(this.myPeerId, getStoredUsername(), this.getShares(), Date.now());
      void putOrUpdate(this.api, DIRECTORY_ROOM_ID, { peers: { [this.myPeerId]: entry } }).catch((err) =>
        console.warn("[Spore P2P] announcing presence failed:", err)
      );
    };
    announce();
    this.presenceTimer = setInterval(announce, PRESENCE_MS);

    if (usingLibp2p()) void this.startLibp2p();
  }

  /** libp2p mode: accept channels from peers, and publish where we can be reached. */
  private async startLibp2p(): Promise<void> {
    libp2p.onChannel = (dc, libp2pPeer, label) => {
      if (!label.startsWith(LIBP2P_CHANNEL_PREFIX)) {
        dc.close();
        return;
      }
      const sporePeerId = label.slice(LIBP2P_CHANNEL_PREFIX.length);
      // Wire it now so no message is lost, then drop it if the directory says that Spore peer
      // has a different libp2p identity (the label is only a claim).
      this.wireDataChannel(sporePeerId, { close: () => dc.close() }, dc);
      void this.libp2pInfoOf(sporePeerId).then((info) => {
        if (info && info.libp2p_id !== libp2pPeer) {
          console.warn(`[Spore P2P] libp2p peer ${libp2pPeer} claimed to be ${sporePeerId}; closing`);
          dc.close();
        }
      });
    };
    try {
      const info = await libp2p.start();
      const publish = async () => {
        ourLibp2p = libp2pEntry(info.peerId, await libp2p.hint);
        if (!this.api || this.stopped) return;
        const entry = peerEntry(this.myPeerId, getStoredUsername(), this.getShares(), Date.now());
        void putOrUpdate(this.api, DIRECTORY_ROOM_ID, { peers: { [this.myPeerId]: entry } }).catch((err) =>
          console.warn("[Spore P2P] publishing our libp2p addresses failed:", err)
        );
      };
      await publish();
      this.libp2pTimer = setInterval(() => void publish(), LIBP2P_REPUBLISH_MS);
    } catch (err) {
      console.warn("[Spore P2P] libp2p mode failed to start; connections use WebRTC:", err);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.libp2pTimer) {
      clearInterval(this.libp2pTimer);
      this.libp2pTimer = null;
    }
    if (this.presenceTimer) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
    libp2p.onChannel = null; // the node itself keeps running (radio may use it)
    for (const { pc, dc } of this.peerChannels.values()) {
      try {
        dc.close();
        pc.close();
      } catch {}
    }
    this.peerChannels.clear();
    for (const pending of this.pendingOutgoingSignals.values()) {
      pending.reject(new Error("P2P node stopped"));
      try {
        pending.pc.close();
      } catch {}
    }
    this.pendingOutgoingSignals.clear();
    closeApi(this.api);
    this.api = null;
  }

  private async handleDirectoryState(state: SporeP2pState): Promise<void> {
    if (this.stopped || !this.api) return;
    this.directory = state;

    for (const [sigId, sig] of Object.entries(state.signals)) {
      // 1. Incoming offer for us
      if (sig.to_peer === this.myPeerId && sig.offer && !sig.answer && !this.handledIncomingSignals.has(sigId)) {
        this.handledIncomingSignals.add(sigId);
        void this.acceptOffer(sigId, sig);
      }

      // 2. Answer to our outgoing offer
      if (sig.from_peer === this.myPeerId && sig.answer) {
        const pending = this.pendingOutgoingSignals.get(sigId);
        if (pending) {
          this.pendingOutgoingSignals.delete(sigId);
          void this.completeOutgoingOffer(sig.to_peer, pending, sig.answer);
        }
      }
    }
  }

  private async acceptOffer(sigId: string, sig: P2pSignal): Promise<void> {
    if (!this.api || !sig.offer) return;
    const pc = createPeerConnection(RTC_CONFIG);

    pc.ondatachannel = (ev) => {
      const dc = ev.channel;
      this.wireDataChannel(sig.from_peer, pc, dc);
    };

    try {
      await pc.setRemoteDescription(decodeSignal(sig.offer));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitIceGatheringComplete(pc);

      const encodedAnswer = encodeSignal(pc.localDescription!);
      await putOrUpdate(this.api, DIRECTORY_ROOM_ID, {
        signals: {
          [sigId]: {
            ...sig,
            answer: encodedAnswer,
            ts: Date.now(),
          },
        },
      });
    } catch (err) {
      console.warn("[Spore P2P] Failed to accept offer:", err);
      pc.close();
    }
  }

  private async completeOutgoingOffer(
    remotePeerId: string,
    pending: {
      pc: RTCPeerConnection;
      dc: RTCDataChannel;
      resolve: (dc: RTCDataChannel) => void;
      reject: (err: Error) => void;
    },
    encodedAnswer: string
  ): Promise<void> {
    try {
      await pending.pc.setRemoteDescription(decodeSignal(encodedAnswer));
      if (pending.dc.readyState === "open") {
        this.wireDataChannel(remotePeerId, pending.pc, pending.dc);
        pending.resolve(pending.dc);
      } else {
        pending.dc.addEventListener(
          "open",
          () => {
            this.wireDataChannel(remotePeerId, pending.pc, pending.dc);
            pending.resolve(pending.dc);
          },
          { once: true }
        );
      }
    } catch (err) {
      pending.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private wireDataChannel(remotePeerId: string, pc: { close(): void }, dc: RTCDataChannel) {
    dc.binaryType = "arraybuffer";
    this.peerChannels.set(remotePeerId, { pc, dc });

    dc.onclose = () => {
      const cur = this.peerChannels.get(remotePeerId);
      if (cur?.dc !== dc) return;
      this.peerChannels.delete(remotePeerId);
      // Without this, a peer dropping mid-transfer leaves its downloads "transferring" forever.
      for (const dl of this.activeDownloads.values()) {
        if (dl.targetPeerId === remotePeerId) this.failDownload(dl.transferId, "Peer connection closed");
      }
    };

    // A chunk's promise is returned: over libp2p the peer sends the next ones only as these are
    // written, instead of as fast as the network takes them (they'd pile up in memory).
    dc.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data) as {
            type: string;
            transferId?: string;
            blake3_hash?: string;
            offset?: number;
            error?: string;
          };
          void this.handleControlMessage(remotePeerId, dc, msg);
        } catch {}
      } else if (ev.data instanceof ArrayBuffer) {
        return this.handleBinaryChunk(ev.data);
      }
    };
  }

  private async handleControlMessage(
    remotePeerId: string,
    dc: RTCDataChannel,
    msg: { type: string; transferId?: string; blake3_hash?: string; offset?: number; error?: string }
  ) {
    if (msg.type === "request_file" && msg.transferId && msg.blake3_hash) {
      const track = this.getShares().find((t) => t.blake3_hash === msg.blake3_hash);
      if (!track || !track.path) {
        dc.send(JSON.stringify({ type: "file_error", transferId: msg.transferId, error: "Track not found on peer" }));
        return;
      }
      void this.streamFileToPeer(dc, msg.transferId, remotePeerId, track, msg.offset || 0);
    } else if (msg.type === "cancel_file" && msg.transferId) {
      this.cancelledUploads.add(msg.transferId);
    } else if (msg.type === "file_done" && msg.transferId) {
      const dl = this.activeDownloads.get(msg.transferId);
      if (!dl || dl.cancelled) return;
      // The last chunks may still be on their way to disk: hashed without them, the file is "corrupt".
      await dl.writing;
      if (dl.cancelled) return;
      try {
        const finalPath = await invoke<string>("finalize_download", {
          destDir: dl.destDir,
          filename: relPath(dl.track),
          expectedBlake3: dl.track.blake3_hash,
        });
        this.activeDownloads.delete(msg.transferId);
        dl.callbacks.onComplete(finalPath);
      } catch (err) {
        // Hash mismatch or missing .part: the partial data can't be trusted, start over.
        this.failDownload(msg.transferId, err instanceof Error ? err.message : String(err), { restartFromZero: true });
      }
    } else if (msg.type === "file_error" && msg.transferId) {
      const error = msg.error || "Remote peer failed to send file";
      this.failDownload(msg.transferId, error, { fatal: error === "Track not found on peer" });
    }
  }

  private async streamFileToPeer(
    dc: RTCDataChannel,
    transferId: string,
    remotePeerId: string,
    track: Track,
    startOffset: number
  ) {
    this.cancelledUploads.delete(transferId);
    this.uploadCallbacks?.onUploadStart(transferId, remotePeerId, remotePeerId, track);

    let offset = startOffset;
    const total = track.size_bytes;
    let lastTick = performance.now();
    let lastBytes = offset;

    try {
      while (offset < total) {
        if (this.stopped || dc.readyState !== "open" || this.cancelledUploads.has(transferId)) {
          return;
        }

        if (dc.bufferedAmount > MAX_BUFFERED_AMOUNT) {
          await new Promise((r) => setTimeout(r, 20));
          continue;
        }

        const chunkU8 = new Uint8Array(
          await invoke<ArrayBuffer>("read_file_chunk", { filePath: track.path, offset, length: CHUNK_SIZE })
        );
        if (chunkU8.byteLength === 0) break;

        dc.send(encodeChunkFrame(transferId, offset, chunkU8));
        offset += chunkU8.byteLength;

        const now = performance.now();
        if (now - lastTick >= 350 || offset >= total) {
          const dt = Math.max((now - lastTick) / 1000, 0.05);
          const speedBps = (offset - lastBytes) / dt;
          const etaSecs = speedBps > 0 ? Math.ceil((total - offset) / speedBps) : 0;
          this.uploadCallbacks?.onUploadProgress(transferId, offset, speedBps, etaSecs);
          lastTick = now;
          lastBytes = offset;
        }
      }

      dc.send(JSON.stringify({ type: "file_done", transferId, blake3_hash: track.blake3_hash }));
      this.uploadCallbacks?.onUploadComplete(transferId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        dc.send(JSON.stringify({ type: "file_error", transferId, error: msg }));
      } catch {}
      this.uploadCallbacks?.onUploadError(transferId, msg);
    }
  }

  /** Writes a chunk after the ones before it; the promise settles when it's on disk. */
  private handleBinaryChunk(buf: ArrayBuffer): Promise<void> | undefined {
    const { transferId, offset, chunk } = decodeChunkFrame(buf);
    const dl = this.activeDownloads.get(transferId);
    if (!dl || dl.cancelled) return;
    return (dl.writing = dl.writing.then(() => this.writeChunk(dl, offset, chunk)));
  }

  private async writeChunk(dl: ActiveDownload, offset: number, chunk: Uint8Array) {
    if (dl.cancelled) return;
    const { transferId } = dl;
    try {
      // Raw bytes, `u32 BE head length | JSON head | chunk`: as an argument the chunk would go as
      // a JSON array of numbers, several times its size and slow to build and parse.
      const head = new TextEncoder().encode(JSON.stringify({ destDir: dl.destDir, filename: relPath(dl.track), offset }));
      const body = new Uint8Array(4 + head.byteLength + chunk.byteLength);
      new DataView(body.buffer).setUint32(0, head.byteLength);
      body.set(head, 4);
      body.set(chunk, 4 + head.byteLength);
      await invoke("write_file_chunk", body);

      dl.receivedBytes = Math.max(dl.receivedBytes, offset + chunk.byteLength);
      const now = performance.now();
      if (now - dl.lastTickTime >= 300 || dl.receivedBytes >= dl.track.size_bytes) {
        const dt = Math.max((now - dl.lastTickTime) / 1000, 0.05);
        const speedBps = (dl.receivedBytes - dl.lastTickBytes) / dt;
        const remaining = Math.max(0, dl.track.size_bytes - dl.receivedBytes);
        const etaSecs = speedBps > 0 ? Math.ceil(remaining / speedBps) : 0;
        dl.callbacks.onProgress(dl.receivedBytes, speedBps, etaSecs);
        dl.lastTickTime = now;
        dl.lastTickBytes = dl.receivedBytes;
      }
    } catch (err) {
      this.failDownload(transferId, err instanceof Error ? err.message : String(err));
    }
  }

  /** A peer's libp2p info from the directory (refetched if we haven't seen the peer yet). */
  private async libp2pInfoOf(sporePeerId: string): Promise<Libp2pInfo | null> {
    if (!this.directory?.peers[sporePeerId] && this.api) {
      const { key } = await p2pContractKey(DIRECTORY_ROOM_ID);
      this.directory = (await getOrNull(this.api, key)) ?? this.directory;
    }
    return this.directory?.peers[sporePeerId]?.libp2p ?? null;
  }

  private async getOrConnectChannel(targetPeerId: string): Promise<RTCDataChannel> {
    const existing = this.peerChannels.get(targetPeerId);
    if (existing && existing.dc.readyState === "open") {
      return existing.dc;
    }

    if (!this.api) {
      await this.start(this.myPeerId, this.wsUrl, this.getShares, this.uploadCallbacks!);
    }
    if (!this.api) {
      throw new Error("Freenet node not connected");
    }

    if (usingLibp2p()) {
      const entry = await this.libp2pInfoOf(targetPeerId);
      if (entry) {
        try {
          const dc = await libp2p.connect(entry.libp2p_id, entryHint(entry), LIBP2P_CHANNEL_PREFIX + this.myPeerId);
          this.wireDataChannel(targetPeerId, { close: () => dc.close() }, dc);
          return dc;
        } catch (err) {
          console.warn(`[Spore P2P] libp2p connection to ${targetPeerId} failed; trying WebRTC:`, err);
        }
      }
    }

    const pc = createPeerConnection(RTC_CONFIG);
    const dc = pc.createDataChannel("spore-p2p", { ordered: true });
    dc.binaryType = "arraybuffer";

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGatheringComplete(pc);

    const sigId = `${this.myPeerId}__${targetPeerId}__${Date.now()}`;
    const encodedOffer = encodeSignal(pc.localDescription!);

    return new Promise<RTCDataChannel>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingOutgoingSignals.delete(sigId);
        try {
          pc.close();
        } catch {}
        reject(new Error("Peer did not answer P2P handshake in time"));
      }, 25_000);

      this.pendingOutgoingSignals.set(sigId, {
        pc,
        dc,
        resolve: (openDc) => {
          clearTimeout(timeout);
          resolve(openDc);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        },
      });

      void putOrUpdate(this.api!, DIRECTORY_ROOM_ID, {
        signals: {
          [sigId]: {
            signal_id: sigId,
            from_peer: this.myPeerId,
            to_peer: targetPeerId,
            created_at: Date.now(),
            offer: encodedOffer,
            ts: Date.now(),
          },
        },
      }).catch((err) => {
        clearTimeout(timeout);
        this.pendingOutgoingSignals.delete(sigId);
        pc.close();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  /**
   * Starts (or, with `resumeFrom`, resumes) a download. Failed attempts are retried automatically,
   * resuming from the bytes already written to the .part file.
   */
  async startDownload(
    transferId: string,
    targetPeerId: string,
    track: Track,
    destDir: string,
    callbacks: DownloadCallbacks,
    resumeFrom = 0
  ): Promise<void> {
    const dl: ActiveDownload = {
      transferId,
      targetPeerId,
      track,
      attempt: 0,
      destDir,
      receivedBytes: resumeFrom,
      lastTickTime: performance.now(),
      lastTickBytes: resumeFrom,
      writing: Promise.resolve(),
      paused: false,
      cancelled: false,
      callbacks,
    };
    this.activeDownloads.set(transferId, dl);
    await this.requestFile(dl);
  }

  private async requestFile(dl: ActiveDownload): Promise<void> {
    try {
      const dc = await this.getOrConnectChannel(dl.targetPeerId);
      if (dl.cancelled || this.activeDownloads.get(dl.transferId) !== dl) return;
      dc.send(
        JSON.stringify({
          type: "request_file",
          transferId: dl.transferId,
          blake3_hash: dl.track.blake3_hash,
          offset: dl.receivedBytes,
        })
      );
    } catch (err) {
      this.failDownload(dl.transferId, err instanceof Error ? err.message : String(err));
    }
  }

  /** Schedules a retry with backoff, or reports the final failure. */
  private failDownload(
    transferId: string,
    err: string,
    opts: { fatal?: boolean; restartFromZero?: boolean } = {}
  ): void {
    const dl = this.activeDownloads.get(transferId);
    // A retry is already pending (e.g. channel close right after a chunk error): one failure, one retry.
    if (!dl || dl.cancelled || dl.retryTimer) return;

    if (opts.fatal || dl.attempt >= MAX_DOWNLOAD_RETRIES) {
      this.activeDownloads.delete(transferId);
      dl.callbacks.onError(dl.attempt > 0 ? `${err} (after ${dl.attempt} retries)` : err);
      return;
    }

    dl.attempt += 1;
    const delayMs = retryDelayMs(dl.attempt);
    dl.callbacks.onRetry(dl.attempt, MAX_DOWNLOAD_RETRIES, delayMs, err);
    dl.retryTimer = setTimeout(async () => {
      if (opts.restartFromZero) {
        dl.receivedBytes = 0;
        dl.lastTickBytes = 0;
        try {
          await invoke("cancel_download_part", { destDir: dl.destDir, filename: relPath(dl.track) });
        } catch (e) {
          console.error("[Spore P2P] Could not remove bad .part file before retry:", e);
        }
      }
      dl.retryTimer = undefined;
      if (dl.cancelled) return;
      dl.lastTickTime = performance.now();
      void this.requestFile(dl);
    }, delayMs);
  }

  cancelDownload(transferId: string, targetPeerId?: string, destDir?: string, filename?: string): void {
    const dl = this.activeDownloads.get(transferId);
    if (dl) {
      dl.cancelled = true;
      clearTimeout(dl.retryTimer);
      this.activeDownloads.delete(transferId);
    }
    if (targetPeerId) {
      const ch = this.peerChannels.get(targetPeerId);
      if (ch && ch.dc.readyState === "open") {
        try {
          ch.dc.send(JSON.stringify({ type: "cancel_file", transferId }));
        } catch {}
      }
    }
    if (destDir && filename) {
      // After the in-flight write, or it could recreate the .part we just removed.
      void (dl?.writing ?? Promise.resolve())
        .then(() => invoke("cancel_download_part", { destDir, filename }))
        .catch(() => {});
    }
  }
}
