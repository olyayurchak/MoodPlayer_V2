# MoodPlayer

MoodPlayer is a responsive browser music player that uses facial cues to suggest one of three playlists: **Happy**, **Melancholic**, or **Chill**. The suggestion is experimental and intended for music discovery. It does not assess psychological or emotional state.

**Intro → camera permission → face scan → suggested playlist → Player**

Listeners can confirm the suggestion or choose a different mood after the scan. The current entry flow requires camera access. A camera-free entry path remains a product decision.

## Features and stack

- Three bundled mood playlists, with playback, seeking, volume, shuffle, repeat, and an Up Next queue.
- Optional hand gestures for playback and track navigation, with equivalent on-screen controls.
- Browser-side face and gesture processing with MediaPipe Tasks Vision, a Web Audio waveform, and a Three.js / React Three Fiber Intro.
- React 19, TypeScript, Vite 8, and Tailwind CSS 4.

## Quick start

From a fresh clone, use Node 24.x (CI uses 24.15.0), pnpm 10.34.3, and Git LFS. If pnpm is unavailable and Corepack is installed, run `corepack enable` first. The repository declares the pnpm version in `package.json`.

```sh
git lfs install
git lfs pull
node scripts/verify-lfs.mjs
pnpm install --frozen-lockfile
pnpm dev
```

Open [http://localhost:8443](http://localhost:8443). Vite uses port 8443 unless `PORT` is set and reports an error if the selected development port is occupied. Camera access requires a secure context. Use localhost for local development or HTTPS on another device.

## Verification

- `pnpm check` runs tests, type-checking, and a production build.
- `pnpm lint` and `pnpm format:check` run the standalone code quality checks.
- `pnpm test:coverage` reports coverage in the terminal and writes an HTML report under `coverage/`.
- `pnpm build` creates `dist/`. Stop the development server or select a different port before running `pnpm preview`.

The application separates camera ownership, MediaPipe processing, navigation, and audio playback. Regression tests cover lifecycle failures, transition ownership, playlist routing, and playback recovery. Camera frames are processed in the browser, and MediaPipe WASM and model files are fetched from external hosts.

The release candidate at `3aca6675945928fff7b8d3ea7a3b1242a3a9a028` passed hosted Linux CI with **210 tests across 18 suites** and **205 verified Git LFS assets**. Its protected Vercel Preview build also passed. Chrome and Edge were exercised during Stage 08. Authenticated Preview runtime, native Safari and Firefox, physical devices, and screen readers remain pending.

## Documentation

- [Engineering guide](docs/ENGINEERING.md)
- [Product brief](PRODUCT.md)
- [Design system](DESIGN.md)
