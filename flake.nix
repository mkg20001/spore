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
        linuxLibs = with pkgs; [ webkitgtk_4_1 gtk3 libsoup_3 glib-networking openssl alsa-lib ]
          # WebKitGTK plays <audio>/Web Audio/WebRTC through GStreamer; without these, audio silently fails.
          ++ (with pkgs.gst_all_1; [ gstreamer gst-plugins-base gst-plugins-good gst-plugins-bad gst-libav ]);

        spore = pkgs.rustPlatform.buildRustPackage (finalAttrs: {
          pname = "spore";
          version = "0.1.0";
          src = self;

          cargoRoot = "src-tauri";
          buildAndTestSubdir = "src-tauri";
          cargoLock = {
            lockFile = ./src-tauri/Cargo.lock;
            # Git dependencies need their source hash pinned; update with the rev in Cargo.toml.
            outputHashes."libp2p-rtc-0.1.0" = "sha256-Kb94GmX6KNmLBQnn0agjJ3zMpp+npAzEHQDcKtk0HqE=";
          };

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

          # The WebRTC tests open real peer connections; the build sandbox has only loopback, where
          # webrtc-rs can't create a peer. They run in the dev shell (cargo test) instead.
          # Network tests: no resolver config or real interfaces in the build sandbox.
          checkFlags = [
            "--skip=rtc::tests"
            "--skip=libp2p_link::tests"
          ];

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

        # `nix run .#dev` → `cargo tauri dev` (vite + app with hot reload) inside the dev shell env.
        apps.dev = {
          type = "app";
          program = toString (pkgs.writeShellScript "spore-dev" ''
            exec ${pkgs.nix}/bin/nix develop "''${SPORE_FLAKE:-.}" --command sh -c '[ -d node_modules ] || npm ci; cargo tauri dev'
          '');
        };
      });
}
