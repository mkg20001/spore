import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import App from "./App";
import "./App.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// The e2e harness (e2e/, debug builds with SPORE_E2E=1): a handle on what the UI doesn't show, such as the radio
// player's audio context, for scenarios to check what a listener hears.
void invoke<boolean>("e2e_mode")
  .then(async (on) => {
    if (!on) return;
    const { libp2p } = await import("./lib/libp2p");
    const { lobby } = await import("./lib/freenetLobby");
    (window as unknown as { __sporeE2E: unknown }).__sporeE2E = { libp2p, lobby };
  })
  .catch(() => {});
