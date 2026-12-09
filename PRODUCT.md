# Product

<!-- impeccable:product-schema 1 -->

## Platform

MoodPlayer is a responsive web music player for desktop and mobile browsers.

## Users and purpose

MoodPlayer is for listeners who want a low-effort way to choose background music. It suggests one of three bundled playlists based on facial cues. The listener decides whether the suggestion fits.

The scan is an experimental playlist suggestion. It does not determine a listener's emotion, mental health, or psychological state.

## User journey

1. Start from the Intro and explicitly request camera access.
2. Complete a face scan to receive a suggested mood.
3. Confirm the suggestion, choose another mood, or rescan.
4. Enter the Player with the selected **Happy**, **Melancholic**, or **Chill** playlist. The three playlists bundle playable audio and artwork. The Player also lets listeners switch moods.

The current entry flow requires a completed scan. **Camera-free entry remains an unresolved product decision.** The manual choice on the result screen is available after a suggestion.

## Camera and privacy

- Camera denial, an unavailable camera, and face analysis failures present recovery feedback and a **Try Again** path. A denial does not trigger another automatic permission request.
- Face and gesture processing run in the browser. The scan camera is released when leaving the camera screen. A captured still, when available, is held in memory for the result view and cleared when leaving it.
- The application does not upload camera frames or persist them in browser storage. MediaPipe downloads its WASM and models from external hosts.

## Gestures and inclusive interaction

Gesture controls are optional and off by default. Open palm plays, closed fist pauses, thumb up advances, and thumb down goes back. Each action has an equivalent standard Player control. Turning gestures off releases the gesture camera.

Keyboard operation, visible focus, reduced-motion alternatives, and a 44 × 44 CSS px minimum for mobile touch targets are design requirements. See the [design system](DESIGN.md) for the verified accessibility changes and the [engineering guide](docs/ENGINEERING.md) for the limits of that verification.

## Language and design references

The audited application uses English copy. English and Ukrainian support, with language switching that preserves playback, mood, and navigation state, is a product requirement whose implementation has not been verified.

The [original Figma guidelines](guidelines/Guidelines.md) record the design brief. The [design system](DESIGN.md) records the current treatments and approved changes.
