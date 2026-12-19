// Spore-specific steps the scenarios share: configuring an instance, filling its library through the Shares tab,
// switching tabs, and what a radio listener hears.
import { writeMusic } from "./fixtures.mjs";
import { NOWHERE } from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Configures instance `inst` and reloads it: its name, backend (`libp2p` by default), the run's Freenet testnet and
 * local relay when the run has them, download and music folders. Nothing goes to public services: no SporeFM
 * listing, the local relay as the only libp2p bootstrap.
 */
export async function setup(run, inst, { backend = "libp2p", username = `e2e_${inst.name}` } = {}) {
  const entries = {
    spore_username: username,
    spore_rtc_backend: backend,
    spore_download_dir: inst.downloads,
    spore_share_dir: inst.music,
    spore_station_name: `E2E Station ${inst.name.toUpperCase()}`,
    spore_station_genre: "Test Tones",
    spore_dj_name: `dj_${inst.name}`,
    spore_list_on_sporefm: "false",
  };
  if (run.freenet) entries.spore_freenet_ws_url = run.freenet.wsUrl;
  // The run's relay, or none that answers: never the public relays Spore defaults to.
  entries.spore_libp2p_settings = { node: "builtin", relays: [run.relay?.addr ?? NOWHERE], relayForOthers: false, torFallback: false, onionOnly: false };
  await inst.configure(entries);
  inst.username = username;
}

/** Clicks a main tab (`Search`, `Transfers`, `Shares`, `Radio FM`, `Chat`, `Settings`) and, for radio, a sub-tab. */
export async function tab(inst, name, sub = null) {
  if (name === "Settings") await inst.ui.click("css:button[aria-label=Settings]");
  else {
    // The nav buttons start with their name; badges follow it.
    await inst.page.eval(`(() => { const b = [...document.querySelectorAll('header nav button')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(name)})); if (!b) throw new Error('no tab ${name}'); b.click(); })()`);
  }
  if (sub) await inst.page.eval(`(() => { const b = [...document.querySelectorAll('[role=tablist][aria-label=Radio] [role=tab]')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(sub)})); if (!b) throw new Error('no radio tab ${sub}'); b.click(); })()`);
  await sleep(300);
}

/** Writes the test tones into the instance's music folder and scans it in the Shares tab; returns the tracks. */
export async function scanMusic(inst) {
  const tracks = writeMusic(inst.music, inst.name.toUpperCase());
  await tab(inst, "Shares");
  await inst.ui.fill("Local music directory path", inst.music);
  await inst.ui.click("Scan Directory");
  await inst.ui.waitText(`Scan finished: ${tracks.length} audio tracks`, { timeoutMs: 60_000 });
  return tracks;
}

/** The lp2p: invite of the instance's live station (libp2p mode). */
export const stationInvite = (inst) => inst.page.evalAsync("window.__sporeE2E.libp2p.stationInvite()", { timeoutMs: 60_000 });

/** What the instance's radio player hears now: `{ rms, peakHz, state }` (libp2p listener). */
export function hears(inst, ms = 2000) {
  return inst.ui.probe("window.__sporeE2E.libp2p.player.ctx", "document.querySelector('audio[controls]').srcObject", ms);
}

/** Waits until the listener hears a tone near `hz` (within 4%), loud enough to be music; returns the last probe. */
export async function waitHears(inst, hz, { timeoutMs = 45_000 } = {}) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    try {
      last = await hears(inst);
      if (last.rms > 0.02 && last.peakHz && Math.abs(last.peakHz - hz) / hz < 0.04) return last;
    } catch (e) {
      last = { error: e.message };
    }
    await sleep(1000);
  }
  throw new Error(`${inst.name} didn't hear ${hz} Hz within ${timeoutMs} ms (last: ${JSON.stringify(last)})`);
}

/** Starts a playlist broadcast with a real click (the mixer's audio context only runs after a user gesture). */
export async function startBroadcast(inst) {
  await tab(inst, "Radio FM", "Broadcast");
  await inst.ui.realClick("Playlist");
  await inst.ui.realClick("Start Broadcast");
  await inst.ui.waitText("ON AIR", { timeoutMs: 20_000 });
}

/** Tunes in by invite code (Listen → Advanced: Join by Invite Code), with a real click on Join. */
export async function joinByInvite(inst, invite) {
  await tab(inst, "Radio FM", "Listen");
  await inst.page.eval(`[...document.querySelectorAll('details')].forEach((d) => { if (d.textContent.includes('Join by Invite Code')) d.open = true; })`);
  await inst.ui.fill("css:textarea[aria-label='Invite code']", invite);
  await inst.ui.realClick("css:details[open] button");
}

/** The track `inst` is broadcasting now (from its "Currently Transmitting" panel), among `tracks`. */
export async function onAir(inst, tracks) {
  const titles = JSON.stringify(tracks.map((t) => t.title));
  // The smallest element holding the panel's heading and a title is the panel (the queue is a column apart); the
  // track on air is the first title in it.
  const title = await inst.page.waitFor(
    `(() => { const ts = ${titles}; let best = null; for (const e of document.querySelectorAll('div, section')) { const t = e.textContent; if (!/currently transmitting/i.test(t)) continue; const hit = ts.filter((x) => t.includes(x)).sort((x, y) => t.indexOf(x) - t.indexOf(y)); if (hit.length && (!best || t.length < best.len)) best = { len: t.length, title: hit[0] }; } return best?.title ?? null; })()`,
    { what: `${inst.name}'s track on air`, timeoutMs: 20_000 }
  );
  return tracks.find((t) => t.title === title);
}

/** Makes `inst` broadcast `track` next ("Jump to track" in the queue). */
export async function jumpTo(inst, track) {
  await inst.page.eval(`(() => { const row = [...document.querySelectorAll("[title='Jump to track']")].find((r) => r.textContent.includes(${JSON.stringify(track.title)}) || r.closest('[data-index]')?.textContent.includes(${JSON.stringify(track.title)})); if (!row) throw new Error('no queue row for ${track.title}'); row.click(); })()`);
}

/** Tunes in by the station's spore:radio: link (Freenet lookup, then libp2p audio), with a real click on Listen. */
export async function listenByLink(listener, broadcaster) {
  const room = await broadcaster.page.eval("localStorage.getItem('spore_radio_room_id')");
  await tab(listener, "Radio FM", "Listen");
  await listener.ui.fill("css:#listen-link", `spore:radio:${room}`);
  await listener.ui.realClick("exact:Listen");
}
