# MoodPlayer Engineering Guide

## Application architecture

[The React entry point](../src/main.tsx) mounts [App](../src/App.tsx) and loads the global stylesheet. The product flow is Intro → Camera Permission → Face Scan → Vibe Result → Player. Scanning is a phase of the camera screen.

- **Navigation and result ownership.** [App](../src/App.tsx) owns screen state, scan results, the captured still, and confirmed mood. [`useFadeTransition`](../src/hooks/useFadeTransition.ts) accepts or rejects navigation and owns fade scheduling and cleanup. App updates the accepted result or confirmed mood only after navigation accepts the transition.
- **Scan camera.** [`useCameraStream`](../src/camera/useCameraStream.ts) owns acquisition and release, stops obsolete grants, and handles unexpected track termination. [CameraPermissionScreen](../src/screens/CameraPermissionScreen.tsx) presents permission and retry states. The flow requests access after explicit input, and App releases the scan stream when leaving the camera screen.
- **Face analysis.** [`useFaceLandmarker`](../src/camera/useFaceLandmarker.ts) owns model initialization and inference. It uses a fresh-frame signal where available. [`useHeadPose`](../src/camera/useHeadPose.ts), [`useExpressionSampler`](../src/camera/useExpressionSampler.ts), and [`useScanProgress`](../src/camera/useScanProgress.ts) handle pose, sampling, and valid scan time. [The mood heuristic](../src/mood/moodHeuristicV1.ts) maps the collected signals to an experimental playlist suggestion. [ScanningVisual](../src/components/ScanningVisual.tsx) handles optional still capture.
- **Gesture recognition.** [`useGestureControls`](../src/gestures/useGestureControls.ts) owns the opt-in Player camera stream and GestureRecognizer lifecycle. [The stabilizer](../src/gestures/gestureStabilizer.ts) filters repeated signals before dispatch. Disabling gestures releases their camera stream. Standard controls provide every gesture action.
- **Player and sound.** [PlayerScreen](../src/screens/PlayerScreen.tsx) coordinates transport and uses [mood playlist selection](../src/data/playerTrack.ts). [`usePlayerAudio`](../src/hooks/usePlayerAudio.ts) owns native media playback, track changes, seeking, and asynchronous playback attempts. [`useWaveformAnalyser`](../src/hooks/useWaveformAnalyser.ts) owns Web Audio analysis and context recovery and disposal. Compact and wide Player layouts share playback state and handlers. The `player-wide` breakpoint switches layouts at **1308 CSS px**, as defined in [the stylesheet](../src/index.css).
- **Maintained and generated source.** Screen, component, hook, and data modules under `src/` hold application logic. `src/imports/` contains Figma-generated or imported reference material. Tailwind explicitly scans the HTML entry and application TypeScript source, excluding test files and `src/imports/`. Vite still reads [Figma site configuration](../.figma/make/site.json) for generated site metadata. The Figma development plugins are scoped to Vite serving.

## Development and quality checks

Use **Node 24.x** and **pnpm 10.34.3**. Node **24.15.0** is the verified CI version. [`.mise.toml`](../.mise.toml) declares the local toolchain and [`package.json`](../package.json) pins pnpm. Follow the [fresh-clone setup](../README.md#quick-start) to install Git LFS filters, hydrate the checkout, verify payloads, and install from the frozen lockfile.

[Git attributes](../.gitattributes) select LFS-managed assets. Run `node scripts/verify-lfs.mjs` after hydration to compare payload sizes and SHA-256 hashes with committed pointers. Vite serves development and local preview on port 8443 by default. Use a separate port or stop the existing server before starting another process on that port.

- `pnpm test` runs the Vitest suites discovered under `src/`.
- `pnpm test:coverage` runs the suites with V8 coverage and produces terminal and local HTML reports.
- `pnpm typecheck` runs TypeScript without emitting files.
- `pnpm lint` runs Oxlint. `pnpm format:check` checks the tracked formatting scope with Prettier. `pnpm format` writes formatting changes.
- `pnpm build` type-checks and bundles to `dist/`. `pnpm preview` serves that output for local inspection.
- `pnpm check` runs tests, TypeScript, and the production build locally. Run lint and formatting checks separately.

The [GitHub Actions workflow](../.github/workflows/ci.yml) runs the `check` job on Linux. It hydrates and verifies LFS, logs the toolchain, installs with `--frozen-lockfile`, checks lint and formatting, runs tests with coverage, and builds. Coverage is diagnostic evidence without a percentage gate.

## Camera, privacy, and accessibility

The scan and gesture models process camera frames in the browser. App can hold a single scan still in memory for the result view and clears it when leaving that view. The application does not upload camera frames or persist them to browser storage. [Shared MediaPipe configuration](../src/config/mediapipe.ts) pins WASM to **0.10.35** on jsDelivr. The face and gesture models download from Google Cloud Storage. Those requests deliver model resources to the browser.

Camera access requires localhost or HTTPS and browser permission. Manual mood override is available after a scan suggestion. Camera-free entry remains an open product decision. The heuristic suggests one of three playlists and does not diagnose a user’s mood or mental health.

Stage 08 verified mobile queue keyboard access and focus restoration, the Player breakpoint, destination focus and status announcements, volume focus, Happy transport glyph contrast, Choose Vibe disclosure semantics, and enlarged mood-label reflow. Chrome and Edge were exercised. Native Safari, Firefox, real Android and iOS devices, physical camera and gesture behavior, and screen-reader testing remain outstanding. The available evidence does not establish full WCAG 2.2 AA conformance or complete browser compatibility.

## Release workflow and readiness

The local `integration/release-readiness` branch reconciles verified develop and the then-current main while preserving both histories. Review and verify the exact candidate SHA before publishing it to the integration branch with owner authorization. Keep production promotion separate from Preview creation.

- **Hosted CI passed** on Linux for `3aca6675945928fff7b8d3ea7a3b1242a3a9a028` in run `48173363053`. This revision passed **210 tests across 18 suites** and **205 LFS integrity checks**, plus lint, formatting, coverage execution, TypeScript, and the production build.
- **Protected Preview build passed** for the same SHA. The integration Preview used pnpm **10.34.3** with a frozen lockfile and verified all 205 LFS payloads before Vite built `dist/`. Vercel manages the Node **24.x** patch version. Signed-out application and media requests redirected to sign-in.
- **Hosted runtime verification is deferred.** Intro rendering was observed in signed-in Chrome. Asset hash and size parity, media MIME types, cache and range responses, and the full hosted scan-to-Player and gesture flows remain open.
- **Production** was last verified at `2b8ccd152e0096c19b82fe6835e4a5c692c3deab`. Stage 09 received a partial pass for release engineering because build and CI verification are complete while release gates remain open.

### Production release checklist

1. Confirm the exact revision, passing hosted `check` job, and required status-check enforcement on the intended protected GitHub branch.
2. Confirm the protected HTTPS Preview matches the revision and complete the outstanding authenticated media and runtime checks.
3. Complete the outstanding independent-browser, physical-device, and assistive-technology checks.
4. Obtain explicit owner approval for production promotion of that revision, then record the promoted SHA and verify the production alias.
