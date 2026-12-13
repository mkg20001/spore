// The standalone radio listener (listen/, src/listen/): a static site, deployable anywhere.
// `npm run dev` serves it too, at /listen/.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  root: "listen",
  base: "./",
  // Its own pre-bundle cache (resolved from root): sharing node_modules/.vite with the app's dev
  // server makes each one rewrite the other's deps, and the app ends up with two Reacts.
  cacheDir: "../node_modules/.vite-listen",
  plugins: [react(), tailwindcss()],
  server: { port: 1620, strictPort: true },
  build: { outDir: "../dist-listen", emptyOutDir: true },
});
