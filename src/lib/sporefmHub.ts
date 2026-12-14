// SporeFM hub: lists live stations on the web so people without a Freenet node can find them.
// A station with an lp2p: invite can be heard in any browser through SporeFM's listen page.

export const DEFAULT_HUB_URL = 'https://sporefm.scobrudot.dev';

export interface HubStation {
  /** Stable per install (the radio room id): the hub's key for this station. */
  room: string;
  station_name: string;
  dj_name: string;
  genre: string;
  now_playing: string;
  /** `spore:radio:<room>`, for listeners with Spore. */
  link: string;
  /** `lp2p:` invite for browser listeners; empty outside libp2p mode. */
  invite: string;
}

// Proves to the hub that later updates for this room come from the same install.
function hubSecret(): string {
  let secret = localStorage.getItem('spore_hub_secret');
  if (!secret) {
    secret = crypto.randomUUID();
    localStorage.setItem('spore_hub_secret', secret);
  }
  return secret;
}

/** Lists (live: true) or unlists (live: false) the station on the hub. */
export async function announceToHub(hubUrl: string, station: HubStation, live: boolean): Promise<void> {
  const res = await fetch(`${hubUrl.replace(/\/+$/, '')}/api/live`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...station, live, secret: hubSecret() }),
    keepalive: !live, // let the unlist go out even if the window is closing
  });
  if (!res.ok) throw new Error(`SporeFM hub: HTTP ${res.status}`);
}
