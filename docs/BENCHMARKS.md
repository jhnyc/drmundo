# Backend & Performance Benchmarks

This document records the benchmark methodology and results used to compare the Node.js (`src/server/`), Go (prototype, removed), and Rust (`server-rs/`) backends under load, as well as a summary of the backend and frontend optimizations implemented in the codebase.

## Decision

- **Production (Render Docker via `Dockerfile` & `render.yaml`):** Runs the **Rust** backend (`server-rs/`), which used ~90% less peak RAM (`7.6 MB` vs `77.2 MB`), ~35% less CPU (`7.7%` vs `11.9%`), and lower WebSocket ping latency than Node.js at 50 active rooms / 100 concurrent clients.
- **Local development & default npm scripts (`npm start`, `npm dev`, `npm test`):** Keep **Node.js** (`dist/server.js`) as the zero-setup default, with `npm run test:rust` and `npm run start:rust` available for the Rust backend.
- **Go prototype (`server-go/`):** Removed after benchmarking showed higher CPU (`22.5%`), higher peak RSS (`28.0 MB`), and a larger binary (`9.0 MB`) than Rust (`1.7 MB`).

---

## Test Harness & Environment

- **Harness:** `npm run bench:backends` (`scripts/benchmark-backends.mjs`)
- **Workload:**
  - **50 concurrent active rooms** (25 Dr. Mundo mirrors + 25 Cho'Gath mirrors = **100 WebSocket clients**)
  - **Idle phase:** 2 s settle + 3 s idle sampling window (`ps -o rss=,time=`)
  - **Active phase:** 10 s playing window with 60 Hz server simulation ticks, 30 Hz `state_snapshot` broadcasts (~33.3 ms target interval), `move` inputs every 200 ms, `cast_q` every 400 ms, and `ping` every 250 ms across all 100 sockets
- **Environment:**
  - OS / CPU: macOS (`Darwin arm64`), Apple M4 (10 cores)
  - Runtimes: Node.js `v26.6.0`, Rust `rustc 1.98.0 (88d9e12ae 2026-08-18)`, Go `go1.25.0 darwin/arm64`

---

## 3-Way Comparison (Node.js vs Go vs Tuned Rust)

| Backend | Bin Size | Idle RSS | Idle CPU | Load Avg RSS | Load Peak RSS | Load CPU Time | Avg CPU % | Snap p50/p95/p99 (ms) | Ping p50/p95/p99 (ms) | Snaps | Errors |
|---------|----------|----------|----------|--------------|---------------|---------------|-----------|------------------------|------------------------|-------|--------|
| Node.js (TS) | N/A | 68.9 MB | 0.00% | 75.5 MB | 77.2 MB | 1190 ms | 11.9% | 34.9 / 37.9 / 40.1 | 2.73 / 5.61 / 7.39 | 29097 | 0 |
| Go (prototype, removed) | 9.0 MB | 11.8 MB | 0.00% | 27.0 MB | 28.0 MB | 2250 ms | 22.5% | 33.4 / 36.7 / 38.7 | 2.77 / 5.12 / 6.35 | 30387 | 0 |
| **Rust (`server-rs/`)** | **1.7 MB** | **2.5 MB** | **0.00%** | **7.5 MB** | **7.6 MB** | **770 ms** | **7.7%** | **33.3 / 36.5 / 38.9** | **2.25 / 4.27 / 5.46** | **30455** | **0** |

### Key Takeaways

- **vs Node.js (TS):**
  - ~96% lower idle RSS (`2.5 MB` vs `68.9 MB`)
  - ~90% lower peak RSS under 100-client load (`7.6 MB` vs `77.2 MB`)
  - ~35% lower CPU time under load (`770 ms` / `7.7%` vs `1190 ms` / `11.9%`)
  - Lower ping latency (`2.25 / 4.27 / 5.46 ms` vs `2.73 / 5.61 / 7.39 ms`) and exact 30 Hz median snapshot pacing (`33.3 ms` p50 vs `34.9 ms`)
- **vs Go prototype:**
  - ~73% lower peak RSS under load (`7.6 MB` vs `28.0 MB`)
  - ~66% lower CPU time under load (`770 ms` / `7.7%` vs `2250 ms` / `22.5%`)
  - 5.3x smaller stripped release binary (`1.7 MB` vs `9.0 MB`)

---

## Rust Tuning Impact (Initial vs Tuned)

Switching the Rust server from Tokio's multi-threaded runtime + default 128 KB WebSocket buffers + cloned snapshot structs to `current_thread`, 4 KB WebSocket read/write buffers, a reused JSON scratch buffer, borrowed `StateSnapshotRef` serialization, and shared `Utf8Bytes` fanout cut active RSS by >60% and CPU time by >50%:

| Rust Revision | Idle RSS | Load Avg RSS | Load Peak RSS | Load CPU Time | Avg CPU % | Ping p50/p95/p99 (ms) |
|---------------|----------|--------------|---------------|---------------|-----------|------------------------|
| Initial (multi-thread Tokio, 128 KB WS buffers, cloned snapshot structs) | 2.8 MB | 20.0 MB | 20.1 MB | 1570 ms | 15.7% | 2.71 / 4.46 / 5.48 |
| Tuned (`current_thread` Tokio, 4 KB WS buffers, borrowed `StateSnapshotRef` + reused buffer + `Utf8Bytes`) | 2.5 MB | 7.5 MB | 7.6 MB | 770 ms | 7.7% | 2.25 / 4.27 / 5.46 |

---

## Post-Cleanup Verification Run (Node.js vs Rust)

Final verification run of `npm run bench:backends` after removing `server-go/`:

| Backend | Bin Size | Idle RSS | Idle CPU | Load Avg RSS | Load Peak RSS | Load CPU Time | Avg CPU % | Snap p50/p95/p99 (ms) | Ping p50/p95/p99 (ms) | Snaps | Errors |
|---------|----------|----------|----------|--------------|---------------|---------------|-----------|------------------------|------------------------|-------|--------|
| Node.js (TS) | N/A | 68.9 MB | 0.00% | 75.6 MB | 77.0 MB | 1240 ms | 12.4% | 34.7 / 37.4 / 42.1 | 3.16 / 7.11 / 8.12 | 29331 | 0 |
| Rust | 1.7 MB | 2.5 MB | 0.00% | 7.6 MB | 7.6 MB | 780 ms | 7.8% | 33.4 / 36.4 / 41.9 | 2.62 / 4.69 / 5.81 | 30385 | 0 |

---

## Static Asset Gzip Compression

- `/three/build/three.module.js`: **`1283.9 KB` raw -> `260.4 KB` gzipped** (~79.7% wire reduction)
- Both backends serve compressible assets (`.js`, `.mjs`, `.css`, `.html`, `.json`, `.obj`, `.svg`) from an in-memory `mtime`-validated gzip cache with cache headers (`immutable` for `/three/*`, `max-age=86400` for `/assets/*`, `no-cache` for app HTML/JS/CSS).

---

## Key Optimizations Summary

### Backend (`server-rs/` and `src/server/`)
- **Single-source config export:** `scripts/export-gameplay-config.mjs` generates `shared/gameplay-config.json` from `src/shared/` during `npm run build` so Node.js and Rust share identical physics, cooldowns, ranges, and damages (verified by test parity).
- **Zero-allocation snapshot serialization (`server-rs/`):** `serialize_state_snapshot_utf8` serializes borrowed `StateSnapshotRef` data into a reused `Vec<u8>` buffer and fans out `Utf8Bytes` across clients per room.
- **Socket & WebSocket tuning:** `TCP_NODELAY` (`NoDelayListener`), `read_buffer_size(4096)`, `write_buffer_size(4096)`, `max_write_buffer_size(16384)`, `max_message_size(4096)`, bounded per-client send queues, and `perMessageDeflate: false` on Node.js.
- **Idle-sleeping tick & dirty persistence:** Simulation loop sleeps when no rooms are actively simulating; snapshot persistence serializes only when dirty and expires empty restored rooms after 5 minutes.
- **Hot-path math:** Replaced `Math.hypot` calls in simulation/action/bot loops with squared-distance comparisons.

### Frontend (`src/client/` and `public/styles.css`)
- **Scene & asset memory (`scene.ts`, `champion.ts`):** Shared `gltfTemplateCache` across mirror champion rigs (`SkeletonUtils.clone`), pruned unreferenced animations and hidden meshes/textures at load time, fixed champion-swap GPU/RAM leaks (`mixer.uncacheRoot` + cloned material disposal), lazy KTX2 worker with idle disposal, and reduced ground mesh subdivisions (`64x64` -> `48x48`).
- **GPU VFX pooling (`vfx.ts`):** Consolidated sparkle/orb particles into a 192-slot `THREE.Points` `ShaderMaterial`, pooled ring bursts, move-click indicators, and Ghost ribbons with swap-and-pop cleanup and shader prewarming.
- **Frame loop & DOM (`game.ts`, `hud.ts`, `styles.css`, `audio.ts`):** Paused `requestAnimationFrame` when tab is hidden, capped lobby idle rendering at ~30 FPS, deferred `mousemove` raycasting, removed expensive `backdrop-filter: blur(...)` layers, switched HP bars and minimap dots to GPU transforms (`scaleX` / `translate3d`), pooled 12 floating combat text nodes, and lazy-warmed per-champion audio with node disconnection.

---

## How to Reproduce

```bash
npm run build
npm run build:rust
npm run bench:backends
```
