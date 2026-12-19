// Manual (serverless) WebRTC signaling for Spore Radio: no signaling server, no Freenet contract.
// The broadcaster generates an "invite code" (their SDP offer, base64), the listener pastes it in and
// gets back an "answer code" which they send to the broadcaster (e.g. as a Radica DM) to complete the
// one-to-one connection. Audio then flows peer-to-peer over the resulting RTCPeerConnection's track.
//
// shortcut: STUN-only (stun.l.google.com), no TURN relay, so a connection between two peers both behind
// symmetric NAT can fail to establish. Upgrade: add a TURN server to RTC_CONFIG when that happens often.
import { createPeerConnection, usingLibp2p } from "./rtc";
import { libp2p } from "./libp2p";
import { decodeLibp2pInvite, isLibp2pInvite, normalizeRadioMeta, parseRadioMetaJson, type RadioMeta } from "./libp2pRadio";

export const RADIO_META_CHANNEL = "radio-meta";
const radioMetaChannels = new WeakMap<RTCPeerConnection, { dc: RTCDataChannel; last: string | null }>();

/** Sends live station metadata (now playing, on_mic, liner notes) over a WebRTC peer's `radio-meta` channel.
 *  If the channel isn't open yet, the payload is cached and sent automatically when it opens. */
export function sendRadioMeta(pc: RTCPeerConnection, meta: RadioMeta): void {
  const entry = radioMetaChannels.get(pc);
  if (!entry) return;
  const payload = JSON.stringify(normalizeRadioMeta(meta));
  if (entry.last === payload) return;
  entry.last = payload;
  if (entry.dc.readyState === "open") {
    try {
      entry.dc.send(payload);
    } catch {
      // ignore transient send errors
    }
  }
}

// In libp2p mode an invite is "lp2p:" + the broadcaster's PeerId and addresses: listeners dial it
// directly, so there's no answer code. Any lp2p: invite is joined over libp2p, whatever the backend.

/** Whether the broadcaster needs the listener's answer code to finish connecting. */
export const inviteNeedsAnswer = (inviteCode: string): boolean => !isLibp2pInvite(inviteCode);

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
};

function encodeSignal(desc: RTCSessionDescriptionInit): string {
  return btoa(unescape(encodeURIComponent(JSON.stringify(desc))));
}

function decodeSignal(code: string): RTCSessionDescriptionInit {
  return JSON.parse(decodeURIComponent(escape(atob(code.trim()))));
}

/** Non-trickle ICE: wait for gathering to finish so the one exchanged code carries every candidate.
 *  Caps the wait at 4s: a flaky network (or a STUN server that never answers) must not hang the UI
 *  forever — proceeding with whatever candidates gathered so far still works on a shared LAN, and
 *  otherwise the connection simply fails to establish rather than the invite/answer code never appearing. */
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

/** Broadcaster side: start one connection for one listener, offering `stream` (see captureBroadcastStream).
 *  In libp2p mode it's the station's invite instead, for any number of listeners, and no `pc`: they
 *  show up through `libp2p.onRadioListener`, and the broadcast must be acquired already. */
export async function createRadioOffer(stream: MediaStream): Promise<{ pc: RTCPeerConnection | null; inviteCode: string }> {
  if (usingLibp2p()) return { pc: null, inviteCode: await libp2p.stationInvite() };
  const pc = createPeerConnection(RTC_CONFIG);
  for (const track of stream.getTracks()) pc.addTrack(track, stream);
  const dc = pc.createDataChannel(RADIO_META_CHANNEL, { ordered: true });
  const entry = { dc, last: null as string | null };
  radioMetaChannels.set(pc, entry);
  dc.addEventListener("open", () => {
    if (entry.last && dc.readyState === "open") {
      try {
        dc.send(entry.last);
      } catch {
        // ignore transient send errors
      }
    }
  });
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitIceGatheringComplete(pc);
  return { pc, inviteCode: encodeSignal(pc.localDescription!) };
}

/** Broadcaster side: finish the handshake once the listener sends back their answer code. */
export async function completeRadioOffer(pc: RTCPeerConnection, answerCode: string): Promise<void> {
  await pc.setRemoteDescription(decodeSignal(answerCode));
}

/** Listener side: paste the broadcaster's invite code, get back an answer code to send them, and the
 *  incoming audio stream (resolves once the first track arrives). A libp2p invite needs no answer:
 *  we tune in with `ticket`, a random one if not given (or the invite's, from an older Spore). */
export async function joinRadioOffer(
  inviteCode: string,
  ticket: string = crypto.randomUUID()
): Promise<{ pc: RTCPeerConnection; answerCode: string; remoteStream: Promise<MediaStream> }> {
  if (isLibp2pInvite(inviteCode)) {
    const invite = decodeLibp2pInvite(inviteCode);
    const { session, stream } = await libp2p.listenRadio(invite.peer, invite.hint, invite.ticket ?? ticket, invite.stream, invite.v2);
    return { pc: session as unknown as RTCPeerConnection, answerCode: "", remoteStream: Promise.resolve(stream) };
  }
  const pc = createPeerConnection(RTC_CONFIG);
  // Assign ondatachannel (not addEventListener): RustPeerConnection only invokes this callback.
  pc.ondatachannel = ({ channel }) => {
    if (channel.label !== RADIO_META_CHANNEL) return;
    channel.addEventListener("message", (ev) => {
      const raw =
        typeof ev.data === "string"
          ? ev.data
          : ev.data instanceof ArrayBuffer
            ? new TextDecoder().decode(ev.data)
            : "";
      if (!raw) return;
      const meta = parseRadioMetaJson(raw);
      if (meta) pc.dispatchEvent(new CustomEvent("station", { detail: meta }));
    });
  };
  const remoteStream = new Promise<MediaStream>((resolve) => {
    pc.addEventListener("track", (e) => resolve(e.streams[0]), { once: true });
  });
  await pc.setRemoteDescription(decodeSignal(inviteCode));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitIceGatheringComplete(pc);
  return { pc, answerCode: encodeSignal(pc.localDescription!), remoteStream };
}
