# Cutdown

A fast, lightweight, cross-platform desktop clip trimmer, cropper, and re-encoder built with **Tauri v2** and **Rust** — inspired by Adobe Media Encoder, designed for OBS and Nvidia ShadowPlay clips.

- **100% local & offline:** No accounts, no uploads, no telemetry.
- **Media-Encoder ergonomics:** Per-field **Match Source** toggles, codec-focused presets (built-in + custom), frame-accurate trimming, visual crop with aspect presets, multi-track audio picker with live auditioning & auto-mix, and a collapsible batch queue.
- **Fit to Size that actually fits:** Live Green/Amber/Red viability feedback as you trim, strict decimal MB limit guarantees with automatic overshoot retry, and one-click resolution/FPS/codec suggestions when a clip is tight.
- **Hardware accelerated by default:** Live-probed GPU / Apple Media Engine encoding (VideoToolbox, NVENC, AMF, QSV, VAAPI) with automatic CPU fallback and a simple *"Max quality (slower)"* 2-pass option.
- **Non-destructive by design:** Never modifies or overwrites source or existing files; writes atomically via `.part` files and auto-increments collisions.

See [SPEC.md](./SPEC.md) for the complete sharpened specification, architecture, and phased build plan.
