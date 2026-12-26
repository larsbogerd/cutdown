# Cutdown

A fast, lightweight, cross-platform desktop clip trimmer, cropper, and re-encoder built with **Tauri v2** and **Rust** — inspired by Adobe Media Encoder, designed for OBS and Nvidia ShadowPlay clips.

- **100% local media processing:** No accounts, no uploads, no telemetry. Cutdown checks GitHub for app updates on launch (can be turned off in Settings for strict zero-network offline use).
- **Media-Encoder ergonomics:** **Match source** for every setting, codec-focused presets (built-in + custom), frame-accurate trimming, visual crop with aspect presets, multi-track audio picker with live auditioning & auto-mix, and a collapsible batch queue.
- **Fit to Size that actually fits:** Live Green/Amber/Red viability feedback as you trim, strict decimal MB limit guarantees with automatic overshoot retry, and one-click resolution/FPS/codec suggestions when a clip is tight.
- **Hardware accelerated by default:** Live-probed GPU / Apple Media Engine encoding (VideoToolbox, NVENC, AMF, QSV, VAAPI) with automatic CPU fallback and a simple *"Max quality (slower)"* 2-pass option.
- **Non-destructive by design:** Never modifies or overwrites source or existing files; writes atomically via `.part` files and auto-increments collisions.

See [SPEC.md](./SPEC.md) for the complete sharpened specification, architecture, and phased build plan.

## Releasing signed updates

Builds without a signing key work normally, but their in-app updater is disabled. To enable it:

1. Create a key pair with `bun run tauri signer generate -w ~/.tauri/cutdown.key`. Keep the private key out of the repository, and back it up: installed copies only accept updates signed with it.
2. Put the **public** key in `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.
3. Add `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` as GitHub Actions secrets.
4. Push a `v*` tag, download the CI artifacts into one folder, and build the manifest:

   ```sh
   bun scripts/generate-latest-json.mjs --version 0.2.0 --dir artifacts --notes-file notes.md --out latest.json
   ```

5. Publish a GitHub release for the tag with the installers, the Windows portable zip, `Cutdown.app.tar.gz` and `latest.json`.

The updater reads `releases/latest/download/latest.json`, so the repository must be public and the release must not be a draft or a pre-release.
