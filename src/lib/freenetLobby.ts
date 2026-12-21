import {
  ContractContainer,
  ContractKey,
  ContractType,
  DeltaUpdate,
  FreenetWsApi,
  GetRequest,
  PutRequest,
  UpdateData,
  UpdateDataType,
  UpdateRequest,
  WasmContractV1,
} from "@freenetorg/freenet-stdlib";
import { ContractCodeT } from "@freenetorg/freenet-stdlib/common";
import { RelatedContractsT } from "@freenetorg/freenet-stdlib/client-request";
import { blake3 } from "@noble/hashes/blake3.js";
import lobbyWasmUrl from "../wasm/lobby_contract.wasm?url";
import { closeApi, openFreenetSocket, withTimeout, type UpdateNotificationLike } from "./freenetRadio";
import { getOrCreatePeerId, getStoredUsername } from "./freenetP2p";
import { notFuture } from "./clockSkew";

// Mirrors lobby-contract/src/lib.rs.
export interface ChatMessage {
  id: string;
  peer_id: string;
  nick: string;
  text: string;
  ts: number;
}

export interface PublicStation {
  peer_id: string;
  station_name: string;
  dj_name: string;
  genre: string;
  /** `spore:radio:<room>`; empty once the DJ goes off air. */
  link: string;
  ts: number;
}

export interface LobbyState {
  messages: Record<string, ChatMessage>;
  stations: Record<string, PublicStation>;
}

export const MAX_TEXT_LEN = 500;
const MAX_MESSAGES = 200;
const LOBBY_ROOM = "spore-lobby-v1";
/** Stations re-publish every 30s while live; older than this means the DJ crashed or quit. */
const STATION_STALE_MS = 2 * 60_000;
const POLL_MS = 10_000;
const RECONNECT_MS = 5_000;

const enc = new TextEncoder();
const dec = new TextDecoder();
const asBytes = (b: Uint8Array): number[] => b as unknown as number[];
const toU8 = (s: Uint8Array | number[]): Uint8Array => (s instanceof Uint8Array ? s : new Uint8Array(s));

async function lobbyContract() {
  const r = await fetch(lobbyWasmUrl);
  if (!r.ok) throw new Error(`Failed to load lobby_contract.wasm: HTTP ${r.status}`);
  const code = new Uint8Array(await r.arrayBuffer());
  const hash = blake3(code);
  const params = enc.encode(LOBBY_ROOM);
  const key = new ContractKey(blake3(new Uint8Array([...hash, ...params])), hash);
  return { key, code, params };
}

// shortcut: hides future-dated entries client-side (clockSkew.ts); the contract can't see a clock, so they still take
// a slot (and a future-dated station pins its peer_id until then). Signed entries would fix that.

/** Messages oldest first. */
export function lobbyMessages(s: LobbyState): ChatMessage[] {
  const now = Date.now();
  return Object.values(s.messages)
    .filter((m) => notFuture(m.ts, now))
    .sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
}

export function liveStations(s: LobbyState): PublicStation[] {
  const now = Date.now();
  return Object.values(s.stations).filter((st) => st.link && notFuture(st.ts, now) && now - st.ts < STATION_STALE_MS);
}

class Lobby {
  private state: LobbyState = { messages: {}, stations: {} };
  private listeners = new Set<(s: LobbyState) => void>();
  private api: FreenetWsApi | null = null;
  private key: ContractKey | null = null;
  private connecting: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  status: "offline" | "connecting" | "online" = "offline";
  /** Whether the Freenet node answers; null until the first attempt ends. Unlike `status`, retries don't change it. */
  nodeOnline: boolean | null = null;

  /** Calls `fn` with every state change; connects on first use. */
  subscribe(fn: (s: LobbyState) => void): () => void {
    this.listeners.add(fn);
    fn(this.state);
    void this.connect().catch((e) => console.warn("[Spore Lobby]", e));
    return () => this.listeners.delete(fn);
  }

  async send(text: string): Promise<void> {
    const body = text.trim().slice(0, MAX_TEXT_LEN);
    if (!body) return;
    const peerId = getOrCreatePeerId();
    const msg: ChatMessage = {
      id: `${peerId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      peer_id: peerId,
      nick: getStoredUsername().slice(0, 64),
      text: body,
      ts: Date.now(),
    };
    await this.push({ messages: { [msg.id]: msg }, stations: {} });
  }

  /** List (or, with `link: ""`, unlist) our radio station. */
  async publishStation(st: Omit<PublicStation, "peer_id" | "ts">): Promise<void> {
    const peerId = getOrCreatePeerId();
    const clip = (v: string) => v.slice(0, 256);
    const entry: PublicStation = {
      peer_id: peerId,
      station_name: clip(st.station_name),
      dj_name: clip(st.dj_name),
      genre: clip(st.genre),
      link: clip(st.link),
      ts: Date.now(),
    };
    await this.push({ messages: {}, stations: { [peerId]: entry } });
  }

  private async push(delta: LobbyState): Promise<void> {
    this.apply(delta);
    await this.connect();
    if (!this.api || !this.key) throw new Error("Lobby offline (is Freenet running?)");
    const bytes = enc.encode(JSON.stringify(delta));
    await withTimeout(
      this.api.update(new UpdateRequest(this.key, new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(asBytes(bytes))))),
      "Update lobby"
    );
  }

  private apply(inc: Partial<LobbyState>) {
    const messages = { ...this.state.messages, ...inc.messages };
    const stations = { ...this.state.stations };
    for (const [k, st] of Object.entries(inc.stations ?? {})) {
      if (!stations[k] || st.ts > stations[k].ts) stations[k] = st;
    }
    const ids = Object.keys(messages);
    if (ids.length > MAX_MESSAGES) {
      ids
        .sort((a, b) => messages[b].ts - messages[a].ts || b.localeCompare(a))
        .slice(MAX_MESSAGES)
        .forEach((id) => delete messages[id]);
    }
    this.state = { messages, stations };
    this.listeners.forEach((fn) => fn(this.state));
  }

  /** Connects unless connected or already trying; rejects if the node can't be reached. */
  connect(): Promise<void> {
    if (this.api) return Promise.resolve();
    this.connecting ??= this.open().finally(() => (this.connecting = null));
    return this.connecting;
  }

  private async open(): Promise<void> {
    this.status = "connecting";
    const { key, code, params } = await lobbyContract();
    const keyStr = key.encode();
    let api: FreenetWsApi;
    let dropped: Error | null = null;
    let lost!: (err: Error) => void;
    const closed = new Promise<never>((_, reject) => (lost = reject));
    closed.catch(() => {}); // only the put below waits for it
    try {
      api = await openFreenetSocket(
        (n: UpdateNotificationLike) => {
          if (n.key.encode() !== keyStr) return;
          const raw = n.update?.updateDataType === 2 ? n.update.updateData?.delta : n.update?.updateData?.state;
          if (!raw?.length) return;
          try {
            this.apply(JSON.parse(dec.decode(Uint8Array.from(raw))));
          } catch {
            // ignore malformed notification
          }
        },
        (err) => {
          dropped = err;
          lost(err);
          if (this.api) this.drop();
        }
      );
    } catch (e) {
      this.drop();
      throw e;
    }
    this.nodeOnline = true;
    this.emit();

    const contract = new WasmContractV1(
      new ContractCodeT(asBytes(code), asBytes(key.codePart() ?? new Uint8Array())),
      asBytes(params),
      key
    );
    try {
      const initial = enc.encode(JSON.stringify({ messages: {}, stations: {} }));
      const put = api.put(new PutRequest(new ContractContainer(ContractType.WasmContractV1, contract), asBytes(initial), new RelatedContractsT(), true));
      await withTimeout(Promise.race([put, closed]), "Publish lobby");
    } catch {
      // Already on the network: the get below subscribes.
    }
    if (dropped) {
      this.drop();
      throw dropped;
    }
    this.api = api;
    this.key = key;
    this.status = "online";
    this.apply({});
    await this.refresh();
    // Safety poll in case a notification was missed.
    this.pollTimer = setInterval(() => void this.refresh(), POLL_MS);
  }

  private async refresh(): Promise<void> {
    if (!this.api || !this.key) return;
    try {
      const r = await withTimeout(this.api.get(new GetRequest(this.key, false, true)), "Read lobby");
      if (r.state.length) this.apply(JSON.parse(dec.decode(toU8(r.state))));
    } catch (e) {
      console.warn("[Spore Lobby] refresh failed:", e);
    }
  }

  /** Tells listeners about a status change (a new state object, so React re-renders). */
  private emit() {
    this.state = { ...this.state };
    this.listeners.forEach((fn) => fn(this.state));
  }

  private drop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    closeApi(this.api);
    this.api = null;
    this.key = null;
    this.status = "offline";
    this.nodeOnline = false;
    this.emit();
    clearTimeout(this.retryTimer); // one retry pending, however many attempts failed
    if (this.listeners.size) this.retryTimer = setTimeout(() => void this.connect().catch(() => {}), RECONNECT_MS);
  }
}

export const lobby = new Lobby();
