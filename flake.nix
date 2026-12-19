{
  description = "Spore — P2P music client for Freenet (Tauri 2)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};

        # Native libs Tauri links against on Linux (webkit/gtk/libsoup).
        linuxLibs = with pkgs; [ webkitgtk_4_1 gtk3 libsoup_3 glib-networking openssl alsa-lib libpulseaudio ]
          # WebKitGTK plays <audio>/Web Audio/WebRTC through GStreamer; without these, audio silently fails.
          ++ (with pkgs.gst_all_1; [ gstreamer gst-plugins-base gst-plugins-good gst-plugins-bad gst-libav ]);

        spore = pkgs.rustPlatform.buildRustPackage (finalAttrs: {
          pname = "spore";
          version = "0.1.0";
          src = self;

          cargoRoot = "src-tauri";
          buildAndTestSubdir = "src-tauri";
          cargoLock.lockFile = ./src-tauri/Cargo.lock;

          npmDeps = pkgs.fetchNpmDeps {
            inherit (finalAttrs) src;
            hash = "sha256-mOSvKwusfu7uSnYNA8GHzxpRnsDixEuEt4vsKiM4bAM=";
          };

          nativeBuildInputs = with pkgs; [
            cargo-tauri.hook
            nodejs
            npmHooks.npmConfigHook
            pkg-config
            cmake # builds the bundled libopus (opus crate) for radio audio
          ] ++ pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.wrapGAppsHook3;

          # cmake is only for the opus crate's build script, not a cmake project.
          dontUseCmakeConfigure = true;

          # Network tests run in the dev shell (cargo test) instead: the build sandbox has only
          # loopback, where webrtc-rs can't create a peer.
          checkFlags = [ "--skip=rtc::tests" ];

          buildInputs = pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux linuxLibs;

          meta = {
            description = "Sovereign P2P music streaming and sharing client for Freenet";
            mainProgram = "spore";
          };
        });
      in
      {
        packages.default = spore;

        apps.default = flake-utils.lib.mkApp { drv = spore; };

        devShells.default = pkgs.mkShell {
          inputsFrom = [ spore ];
          packages = with pkgs; [ cargo-tauri rust-analyzer clippy rustfmt ];
          shellHook = ''
            [ ! -f package.json ] || [ -d node_modules ] || npm ci
          '';
        };

        # The e2e harness (e2e/, `npm run e2e`): the dev shell plus a virtual X server, xdotool for clicks that count
        # as user gestures, ImageMagick for screenshots, PulseAudio for each instance's private null sinks (real-time
        # playback, no sound card), and software GL: a host without /run/opengl-driver (a CI
        # runner) has no EGL/GLX vendor for nixpkgs' libglvnd, so WebKitGTK is pointed at mesa's llvmpipe.
        devShells.e2e = pkgs.mkShell {
          inputsFrom = [ spore ];
          packages = with pkgs; [ cargo-tauri xvfb xdotool imagemagick pulseaudio ];
          shellHook = ''
            [ ! -f package.json ] || [ -d node_modules ] || npm ci
          '' + pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
            export __EGL_VENDOR_LIBRARY_FILENAMES=${pkgs.mesa}/share/glvnd/egl_vendor.d/50_mesa.json
            export __GLX_VENDOR_LIBRARY_NAME=mesa
            export LIBGL_DRIVERS_PATH=${pkgs.mesa}/lib/dri
            export GBM_BACKENDS_PATH=${pkgs.mesa}/lib/gbm
            export LIBGL_ALWAYS_SOFTWARE=1
            export FONTCONFIG_FILE=${pkgs.makeFontsConf { fontDirectories = [ pkgs.dejavu_fonts ]; }}
          '';
        };

        # `nix run .#e2e` → build the debug app if needed, then the e2e suite (args go to e2e/run.mjs, e.g.
        # `-- --only radio-relay-fallback`), inside the e2e shell.
        apps.e2e = {
          type = "app";
          program = toString (pkgs.writeShellScript "spore-e2e" ''
            exec ${pkgs.nix}/bin/nix develop "''${SPORE_FLAKE:-.}#e2e" --command sh -c '[ -d node_modules ] || npm ci; [ -x src-tauri/target/debug/spore ] || npm run e2e:build; exec node e2e/run.mjs "$@"' spore-e2e "$@"
          '');
        };

        # `nix run .#dev` → `cargo tauri dev` (vite + app with hot reload) inside the dev shell env.
        # Extra args go to `cargo tauri dev`, e.g. `nix run .#dev -- --config '{...}'` for a second instance.
        apps.dev = {
          type = "app";
          program = toString (pkgs.writeShellScript "spore-dev" ''
            exec ${pkgs.nix}/bin/nix develop "''${SPORE_FLAKE:-.}" --command sh -c '[ -d node_modules ] || npm ci; exec cargo tauri dev "$@"' spore-dev "$@"
          '');
        };
      });
}
