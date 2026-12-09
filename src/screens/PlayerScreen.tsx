import { useCallback, useEffect, useLayoutEffect, useState } from "react"
import { GESTURE_FAILURE_STATUSES, useGestureControls } from "../gestures/useGestureControls"
import type { GestureAction } from "../gestures/gestureConfig"
import AppBackground from "../components/AppBackground"
import MoodPlayerLogo from "../components/MoodPlayerLogo"
import PlayerWaveform, { BAR_COUNT } from "../components/player/PlayerWaveform"
import PlayerControls from "../components/player/PlayerControls"
import GestureControlsPanel from "../components/player/GestureControlsPanel"
import ChooseVibeCard from "../components/player/ChooseVibeCard"
import UpNextPanel from "../components/player/UpNextPanel"
import MobileUpNextSheet, { PEEK_HEIGHT_PX } from "../components/player/MobileUpNextSheet"
import MobilePlayerTriggers from "../components/player/MobilePlayerTriggers"
import { copy as t } from "../content/copy"
import type { MoodId } from "../data/moods"
import { ARTWORK_POSITION_DEFAULT, playlistForMood } from "../data/playerTrack"
import {
  PLAYER_MOOD_ACCENTS,
  PLAYER_SPECTRUM,
  PLAY_LIQUID,
  liquidVars,
} from "../data/playerMoodAccent"
import {
  canSetMediaElementVolume,
  formatPlaybackTime,
  usePlayerAudio,
} from "../hooks/usePlayerAudio"
import { useWaveformAnalyser } from "../hooks/useWaveformAnalyser"

/** Previous's own "restart vs. actually go back" threshold, per this
 *  milestone's explicit spec: past this many seconds into the current
 *  track, Previous restarts it at `0:00` instead of switching tracks —
 *  the usual media-player convention (a press well into a track almost
 *  never means "I meant the *previous* track", it means "start this one
 *  over"). Below/at this threshold (and only if an earlier track exists),
 *  Previous switches back instead. */
const PREVIOUS_RESTART_THRESHOLD_SECONDS = 3

function nextOrderedTrackIndex(currentIndex: number, trackCount: number, repeat: boolean) {
  if (currentIndex < trackCount - 1) return currentIndex + 1
  return repeat ? 0 : null
}

/**
 * The upcoming shuffled order for a `trackCount`-long playlist (Fisher–
 * Yates), as playlist indices; `currentIndex` is the track playing when
 * it's built.
 *
 * - `"rest"` (Shuffle just turned on / the playlist just changed): every
 *   track *except* the current one, so the current track (already
 *   playing) doesn't come round again within this cycle.
 * - `"newCycle"` (Repeat on and the previous cycle just ran out): every
 *   track, with the current one swapped out of first place when there's
 *   an alternative, so it isn't immediately replayed.
 */
function buildShuffleQueue(
  trackCount: number,
  currentIndex: number,
  mode: "rest" | "newCycle",
): number[] {
  const indices = Array.from({ length: trackCount }, (_, index) => index).filter(
    (index) => mode === "newCycle" || index !== currentIndex,
  )
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[indices[i], indices[j]] = [indices[j], indices[i]]
  }
  if (indices.length > 1 && indices[0] === currentIndex) {
    ;[indices[0], indices[1]] = [indices[1], indices[0]]
  }
  return indices
}

/** The artwork panel's Happy-only gradient ring — same masked-gradient-
 *  ring technique (`mask-composite: exclude`) as the selected "Happy"
 *  mood-selector pill's ring and the Up Next current-track row's ring
 *  (`PlayerMoodSelector.tsx`/`UpNextPanel.tsx`), applied here instead of
 *  a real `border` so the artwork image itself keeps rendering at the
 *  panel's full `size-[196px]`/`size-[342px]` box rather than being
 *  inset by an actual border's own width. A first attempt used a real
 *  `border: 1.5px solid ${accent.artworkBorder*}` here, which read as one
 *  flat accent-color stroke rather than the full approved
 *  orange→coral→red gradient sweep Figma shows; this reuses the existing
 *  ring technique instead of that one-off solid border, matching every
 *  other Happy-only ring in this screen. */
function artworkRingStyle(gradient: string | undefined, thickness = "1.5px") {
  return {
    padding: thickness,
    ...(gradient ? { background: gradient } : {}),
    WebkitMask: "linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0)",
    WebkitMaskComposite: "xor",
    maskComposite: "exclude" as const,
  }
}

type PlayerScreenProps = {
  /** The mood the app already knows about — the same one Vibe Result's
   *  manual selector last confirmed (see `App.tsx`'s `handleStartPlaylist`).
   *  This screen doesn't own or duplicate that state; it just starts its
   *  own local `activeMood` (below) from whatever it's handed. */
  mood: MoodId
  /** Forwarded straight to both `MoodPlayerLogo` instances' own `onClick`
   *  (Mobile and Desktop each render their own copy of the header — see
   *  the doc comment above on why this screen uses two independent
   *  trees) — see `App.tsx`'s `handleLogoClick` for the actual "navigate
   *  to Intro" behavior; this screen has no navigation logic of its own. */
  onLogoClick?: () => void
}

/**
 * The Player screen. Reached from Vibe Result's "Start listening" CTA
 * (`App.tsx`). Real playback exists (`usePlayerAudio`, below), including
 * real Shuffle/Repeat playback modes (`isShuffleOn`/`isRepeatOn` and the
 * shuffle queue/history/`"ended"`-auto-advance logic further down this
 * file). Happy plays its real playlist (`playlistForMood`); Melancholic
 * and Chill still share the test tracks. Gesture Controls map recognised
 * hand gestures onto the same Play/Pause/Next/Previous handlers
 * (`useGestureControls`, `handleGestureAction` below).
 *
 * Approved Figma frames: Mobile `289:7420` (430×932 — a duplicated-and-
 * repurposed "iPhone 14 & 15 Pro Max - Intro" frame; its actual content is
 * the Player screen, not the Intro screen — confirmed by inspecting its
 * real content, not its stale layer name), Desktop `290:9470` (1440×1024,
 * "Frame 172"). Colors, gradients, ambient glow, borders, active states,
 * and the waveform are deliberately *not* copied from those frames verbatim
 * (their own accent is a flat `#c43a86` pink, an outdated palette per this
 * task's explicit instruction) — every one of those instead reuses this
 * app's own current approved system: `gradientBorderStyle`/`BORDER_GRADIENT`
 * (`CameraPermissionVisual.tsx`), the `--color-cta-button-from/via/to`
 * brand gradient, and the same glass-pill (`bg-[rgba(255,255,255,0.08)]` +
 * `backdrop-blur-[20px]`) treatment `VibeResultScreen.tsx` already
 * established. Layout, spacing, dimensions, and composition hierarchy
 * *do* come from those two frames.
 *
 * Two independent trees (`player-wide:hidden` / `hidden player-wide:flex`), not one tree with
 * `player-wide:` variants throughout — necessary here (unlike `VibeResultScreen`'s
 * single responsive tree) because Mobile and Desktop don't just resize the
 * same elements, they *reorder* them: Desktop's header is one row (logo |
 * mood selector | language), while Mobile splits that into two stacked
 * rows (logo+language, then the mood selector on its own) per this task's
 * own explicit required Mobile order. A single `player-wide:`-varianted tree can't
 * express "same three groups, different row structure" without duplicating
 * most of the markup anyway, so this follows `CameraPermissionVisual.tsx`'s
 * own established precedent for exactly this situation instead. Up Next
 * itself now genuinely diverges between the two trees for the same
 * reason: Mobile renders `MobileUpNextSheet` (a draggable bottom sheet,
 * portaled to `document.body` — see that component's own doc comment),
 * Desktop keeps rendering the plain `UpNextPanel` it always has, fully
 * unchanged; both are still driven by this same `currentTrackIndex`/
 * `selectTrack` below, never a second independent copy of that state.
 *
 * `activeMood` is local UI state seeded from the `mood` prop (the same
 * "seed from a prop, re-sync if it ever changes while mounted" pattern
 * `VibeResultScreen.tsx` already uses for its own `selectedMood`) — the
 * header mood-selector pills can visually switch which of the three moods
 * is highlighted, matching this task's "same component structure supports
 * all three moods" requirement, but this never re-triggers a scan, never
 * mutates `App.tsx`'s own confirmed-mood state; it does switch to that
 * mood's playlist (see the playlist-switch reset below).
 */
export default function PlayerScreen({ mood, onLogoClick }: PlayerScreenProps) {
  const [activeMood, setActiveMood] = useState<MoodId>(mood)
  // Gesture Controls On/Off — one shared state for the desktop rail's
  // switch and the mobile Gesture Controls popover's switch, and the one
  // input that starts/stops real recognition (`useGestureControls` below).
  const [gesturesOn, setGesturesOn] = useState(false)
  const [gestureActivationFailed, setGestureActivationFailed] = useState(false)

  useEffect(() => {
    setActiveMood(mood)
  }, [mood])

  const moodName = t.vibeResult.moods[activeMood].name

  // `undefined` for any mood without its own approved accent yet
  // (currently Melancholic and Chill) — every component below already
  // treats that as "keep the existing universal Mood Gradient treatment
  // unchanged," so nothing here needs its own mood-by-mood branching.
  const accent = PLAYER_MOOD_ACCENTS[activeMood]
  // Desktop gradient hierarchy (Play → artwork → selected states → flat volume).
  const spectrum = PLAYER_SPECTRUM[activeMood]
  const liquid = PLAY_LIQUID[activeMood]

  // Real Previous/Next state — an index into `tracks` (see `playerTrack.ts`'s
  // own doc comment for why it replaced the old single static
  // `currentTrack` + cloned `upNextTracks`). Owned here, not inside
  // `UpNextPanel`/`PlayerControls`, for the same "one shared source of
  // truth above both the Mobile and Desktop trees" reason `usePlayerAudio`
  // itself is owned here (see that hook's own doc comment).
  const [currentTrackIndex, setCurrentTrackIndex] = useState(0)
  // The active mood's playlist (`playlistForMood`: Happy's real playlist,
  // the shared test tracks otherwise). Switching to a mood with a
  // *different* playlist restarts at its first track (reset below).
  const tracks = playlistForMood(activeMood)
  // Clamped only for the one discarded render where a longer playlist's
  // index briefly meets a shorter one, before the reset below lands.
  const currentTrack = tracks[Math.min(currentTrackIndex, tracks.length - 1)]
  const isFirstTrack = currentTrackIndex === 0
  const isLastTrack = currentTrackIndex === tracks.length - 1

  // Shuffle/Repeat playback modes — both off by default (no persisted
  // preference exists anywhere in this codebase to read instead), lifted
  // here rather than left as `PlayerControls`' own former local UI-only
  // state for the same "one shared source of truth above both the Mobile
  // and Desktop trees" reason every other piece of playback state already
  // is (see `usePlayerAudio`'s own doc comment) — both breakpoints' own
  // `PlayerControls` copy below are now fully controlled for these two,
  // matching Play/Pause/Volume/Previous/Next.
  const [isShuffleOn, setIsShuffleOn] = useState(false)
  const [isRepeatOn, setIsRepeatOn] = useState(false)

  // Shuffle's own upcoming order for the *current* shuffled cycle (front
  // of the array is the next track Next/auto-advance will pick) and the
  // real history of tracks actually played while shuffled (used by
  // Previous, below, instead of a fixed "index − 1" — an actual shuffled
  // order has no well-defined "previous" without remembering where
  // playback really came from). Plain `useState`, not a ref: both directly
  // gate this screen's own `nextDisabled`/`previousDisabled` (a shuffled
  // cycle that's run out, with Repeat off, must visibly disable Next the
  // same way reaching the last track already does normally), which needs
  // to be reactive — a ref mutation alone wouldn't force that re-render.
  // Both arrays stay tiny (never longer than `tracks.length`), so
  // plain state here carries no meaningful cost.
  const [shuffleQueue, setShuffleQueue] = useState<number[]>([])
  const [shuffleHistory, setShuffleHistory] = useState<number[]>([])

  // Playlist switch (mood change between different playlists): restart at
  // the new playlist's first track and reseed Shuffle for it — the old
  // queue/history hold indices into the previous playlist. Adjusted during
  // render (React's "reset state when a prop changes" pattern) so no frame
  // ever pairs the new playlist with the old index.
  const [loadedTracks, setLoadedTracks] = useState(tracks)
  if (loadedTracks !== tracks) {
    setLoadedTracks(tracks)
    setCurrentTrackIndex(0)
    setShuffleQueue(isShuffleOn ? buildShuffleQueue(tracks.length, 0, "rest") : [])
    setShuffleHistory([])
  }

  // The one real `<audio>` element for `currentTrack`'s own `audioSrc` —
  // owned here, not inside either `PlayerControls` copy below, so both
  // the Mobile and Desktop transport rows (and both `PlayerWaveform`
  // copies) stay in sync with the exact same playback no matter which
  // breakpoint's tree is currently visible. See `usePlayerAudio`'s own
  // doc comment for the full reasoning. A `currentTrackIndex` change
  // (Next/Previous switching tracks) changes `currentTrack.audioSrc`,
  // which is exactly the `src` this hook recreates its element around —
  // see that hook's own `wasPlayingRef` for how it resumes playback
  // across that recreation when the previous track was playing.
  const audio = usePlayerAudio(currentTrack.audioSrc)
  const { completion, consumeCompletion, invalidateCompletion, resumeOnNextTrack } = audio
  // Prop-driven mood changes also revoke completion ownership before passive effects.
  useLayoutEffect(() => invalidateCompletion(), [mood, activeMood, invalidateCompletion])

  const handleMoodSelect = (nextMood: MoodId) => {
    if (nextMood !== activeMood) invalidateCompletion()
    setActiveMood(nextMood)
  }
  const [elementVolumeWorks] = useState(canSetMediaElementVolume)
  const isPlaying = audio.status === "playing"
  const showPause = isPlaying || audio.status === "pending" || audio.status === "buffering"
  const playDisabled = audio.status === "error"
  const playbackMessage =
    audio.playbackIssue === "retryable"
      ? t.player.playbackRetry
      : audio.playbackIssue === "source"
        ? t.player.playbackUnavailable
        : ""

  // Live `prefers-reduced-motion`, re-checked on the OS setting's own
  // `change` event (unlike `useFadeTransition.ts`'s one-shot check at the
  // start of a transition, this hook's own animation loop is long-lived —
  // it needs to notice a mid-session setting change, not just whatever was
  // true when the Player first mounted).
  const [reducedMotion, setReducedMotion] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  )
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)")
    const handleChange = () => setReducedMotion(query.matches)
    query.addEventListener("change", handleChange)
    return () => query.removeEventListener("change", handleChange)
  }, [])

  // The one shared real-audio waveform analyser for both `PlayerWaveform`
  // copies below — see that hook's own doc comment for why exactly one
  // instance lives here, alongside `usePlayerAudio` itself.
  const waveformAnalyser = useWaveformAnalyser({
    getAudioElement: audio.getAudioElement,
    hasPlaybackIntent: audio.hasPlaybackIntent,
    src: currentTrack.audioSrc,
    isPlaying,
    barCount: BAR_COUNT,
    reducedMotion,
    // iOS WebKit ignores `HTMLMediaElement.volume`; there the slider drives
    // the Web Audio output gain instead (see `canSetMediaElementVolume`).
    outputGain: elementVolumeWorks ? undefined : audio.volume,
  })

  // Both `PlayerControls` copies' own Play/Pause button call this instead
  // of `audio.toggle` directly — `ensureStarted` must run synchronously
  // inside this real click handler, the same call stack as the user's own
  // gesture, for the `AudioContext` autoplay-resume policy Guidelines §8/
  // §12 call out (see `useWaveformAnalyser`'s own doc comment for the full
  // reasoning); it never affects whether playback itself starts, only
  // whether the waveform's own analyser is wired up to see it.
  const handleTogglePlay = () => {
    if (!audio.hasPlaybackIntent())
      waveformAnalyser.ensureStarted(navigator.userActivation?.isActive === true)
    audio.toggle()
  }

  // Gesture Controls — recognition lives in `useGestureControls`; this
  // screen only maps each action onto its existing playback calls. Neither
  // is a toggle: open palm requests playback and closed fist cancels that
  // intent, including during startup and buffering. Thumb up / thumb down are
  // exactly the Next / Previous buttons (`handleNext` / `handlePrevious`,
  // below): same Repeat boundary, same shuffle queue and history, same
  // restart threshold, same "keeps playing / stays paused" behavior.
  const handleGestureAction = (action: GestureAction) => {
    if (action === "play" && !audio.hasPlaybackIntent() && !playDisabled) {
      waveformAnalyser.ensureStarted()
      audio.play()
    } else if (action === "pause" && audio.hasPlaybackIntent()) {
      audio.pause()
    } else if (action === "next") {
      handleNext()
    } else if (action === "previous") {
      handlePrevious()
    }
  }
  const gestureControls = useGestureControls({ enabled: gesturesOn, onAction: handleGestureAction })
  // Camera denied/unavailable or the model failed: recognition has
  // stopped, so the switch returns to Off rather than claiming it's on.
  // Manual controls are unaffected either way.
  useEffect(() => {
    if (GESTURE_FAILURE_STATUSES.includes(gestureControls.status)) {
      setGestureActivationFailed(true)
      setGesturesOn(false)
    } else if (gestureControls.status === "starting" || gestureControls.status === "active") {
      setGestureActivationFailed(false)
    }
  }, [gestureControls.status])
  // `0–100` for `PlayerControls`' own existing slider range — converted
  // here, at the one boundary between this screen and the `0–1` range
  // `HTMLAudioElement.volume` (and this hook) actually use.
  const volume = Math.round(audio.volume * 100)
  const handleVolumeChange = (next: number) => audio.setVolume(next / 100)

  // Real playback progress once metadata/time updates land; falls back
  // to the placeholder duration label (`data/playerTrack.ts`) only until
  // the browser reports a real `duration` — elapsed always reflects the
  // real `currentTime` (which starts at `0`, so no placeholder is needed
  // there), per this task's own "use real audio metadata for duration
  // where practical" requirement.
  const waveformProgress = audio.duration > 0 ? audio.currentTime / audio.duration : 0
  const elapsedLabel = formatPlaybackTime(audio.currentTime)
  const durationLabel =
    audio.duration > 0 ? formatPlaybackTime(audio.duration) : currentTrack.durationLabel

  // Shared by the Next button and the real end-of-track auto-advance
  // (below) — the one place shuffled navigation actually happens, so
  // neither path can ever drift into its own separate shuffle logic.
  // `forceResume` is `true` only from the auto-advance path (see that
  // effect's own doc comment on why "the track ended" must force
  // playback to continue regardless of the real element's own paused
  // state); the Next *button* always passes `false`, preserving this
  // screen's existing "Next while paused stays paused" behavior exactly.
  const advanceShuffled = useCallback(
    (forceResume: boolean) => {
      let queue = shuffleQueue
      if (queue.length === 0) {
        // This shuffled cycle just ran out. With Repeat off, that's this
        // feature's own explicit "existing end-of-playlist behavior" — do
        // nothing, the same as Next already no-ops on the final track in
        // normal order. With Repeat on, start a brand new valid shuffled
        // cycle (excluding an immediate repeat of the track that just
        // finished the previous one) rather than stopping.
        if (!isRepeatOn) return
        queue = buildShuffleQueue(tracks.length, currentTrackIndex, "newCycle")
      }
      const [nextIndex, ...rest] = queue
      setShuffleHistory((history) => [...history, currentTrackIndex])
      setShuffleQueue(rest)
      if (forceResume) resumeOnNextTrack()
      setCurrentTrackIndex(nextIndex)
    },
    [shuffleQueue, isRepeatOn, tracks.length, currentTrackIndex, resumeOnNextTrack],
  )

  // Next: shuffled order while Shuffle is on (`advanceShuffled`, above);
  // otherwise normal order, which stops at the last track — only Repeat
  // wraps it to the first. Playback state itself needs no explicit handling in
  // either branch: `usePlayerAudio`'s own `wasPlayingRef` already resumes
  // automatically once the new track is ready if (and only if) the
  // *previous* track was actually playing, and stays paused otherwise —
  // this handler only ever needs to move the index.
  const handleNext = () => {
    invalidateCompletion()
    if (isShuffleOn) {
      advanceShuffled(false)
      return
    }
    setCurrentTrackIndex(
      (index) => nextOrderedTrackIndex(index, tracks.length, isRepeatOn) ?? index,
    )
  }

  // Previous: a 3-second threshold still decides "restart the current
  // track" vs. "switch to the previous track" — never both. Below that
  // threshold, normal order steps back one track and stops at the first
  // (only Repeat wraps it to the last). Shuffle follows *actual playback
  // history* (`shuffleHistory`, above) rather than "index − 1" — a
  // shuffled order has no well-defined previous-by-position — and puts the
  // track it leaves back at the front of the queue, so Next returns to it
  // (Previous/Next stay inverses; nothing drops out of the cycle). `seekTo(0)` (not a `src`/index
  // change) is used for both the restart branch and the "no history yet"
  // fallback specifically because it must *not* recreate the `<audio>`
  // element: a real switch already correctly preserves playing/paused
  // state via `usePlayerAudio`'s own resume-on-switch logic, but a
  // restart should just as clearly *keep whatever was already playing*
  // (or stay paused) without ever pausing/reloading the element that
  // logic would otherwise trigger.
  const handlePrevious = () => {
    invalidateCompletion()
    if (audio.currentTime > PREVIOUS_RESTART_THRESHOLD_SECONDS) {
      audio.seekTo(0)
      return
    }
    if (isShuffleOn) {
      if (shuffleHistory.length === 0) {
        audio.seekTo(0)
        return
      }
      const previousIndex = shuffleHistory[shuffleHistory.length - 1]
      setShuffleHistory((history) => history.slice(0, -1))
      setShuffleQueue((queue) => [currentTrackIndex, ...queue])
      setCurrentTrackIndex(previousIndex)
      return
    }
    if (isFirstTrack) {
      if (isRepeatOn) setCurrentTrackIndex(tracks.length - 1)
      return
    }
    setCurrentTrackIndex((index) => index - 1)
  }

  const recoverBeforeTrackNavigation = () => {
    if (audio.hasPlaybackIntent())
      waveformAnalyser.resumeExisting(navigator.userActivation?.isActive === true)
  }
  const handleTransportNext = () => {
    recoverBeforeTrackNavigation()
    handleNext()
  }
  const handleTransportPrevious = () => {
    recoverBeforeTrackNavigation()
    handlePrevious()
  }

  // Previous is disabled/no-op only within its own first
  // `PREVIOUS_RESTART_THRESHOLD_SECONDS` — past that threshold it always
  // has *something* to do (restart), even on the first track/with no
  // history yet. Below that threshold: normally only the very first track
  // disables it, and only with Repeat off (Repeat wraps it to the last);
  // while Shuffle is on, "no history yet" (nothing to go back to) is the
  // equivalent condition instead of `isFirstTrack`, which has no real
  // meaning once order isn't sequential.
  const previousDisabled =
    audio.currentTime <= PREVIOUS_RESTART_THRESHOLD_SECONDS &&
    (isShuffleOn ? shuffleHistory.length === 0 : isFirstTrack && !isRepeatOn)
  // Next disables only when there is genuinely nothing left to advance
  // to: normal order at the final track with Repeat off, or a shuffled
  // cycle that's run out with Repeat off. Repeat being on always gives
  // Next something to do (wrap, or start a fresh shuffled cycle), so it
  // never disables Next in either mode.
  const nextDisabled = isShuffleOn
    ? shuffleQueue.length === 0 && !isRepeatOn
    : isLastTrack && !isRepeatOn

  // Shuffle toggling seeds a fresh shuffled cycle (excluding an immediate
  // repeat of whatever's currently playing) and clears playback history —
  // a clean slate each time Shuffle turns on, rather than resuming
  // whatever an earlier shuffle session happened to leave behind, which
  // would otherwise let a stale, already-consumed queue silently reappear.
  // Turning Shuffle off intentionally leaves the queue/history arrays
  // alone (simply unused while off) rather than clearing them — nothing
  // reads them in normal mode, and turning Shuffle back on already reseeds
  // both from scratch above.
  const handleToggleShuffle = () => {
    const next = !isShuffleOn
    setIsShuffleOn(next)
    if (next) {
      setShuffleQueue(buildShuffleQueue(tracks.length, currentTrackIndex, "rest"))
      setShuffleHistory([])
    }
  }
  const handleToggleRepeat = () => setIsRepeatOn((on) => !on)

  // A completion can be revoked by a newer selection before this effect runs.
  useEffect(() => {
    if (completion === null || !consumeCompletion(completion)) return

    if (isShuffleOn) {
      advanceShuffled(true)
      return
    }
    const nextIndex = nextOrderedTrackIndex(currentTrackIndex, tracks.length, isRepeatOn)
    if (nextIndex === null) return
    resumeOnNextTrack()
    setCurrentTrackIndex(nextIndex)
  }, [
    completion,
    consumeCompletion,
    isShuffleOn,
    advanceShuffled,
    currentTrackIndex,
    tracks.length,
    isRepeatOn,
    resumeOnNextTrack,
  ])

  // The one track-selection handler for both Up Next lists (Desktop
  // `UpNextPanel` and Mobile `MobileUpNextSheet`, via `onSelectTrack`) —
  // neither component has a track-switching system of its own. Reuses the exact same `currentTrackIndex` state (and,
  // through it, `usePlayerAudio`'s own existing resume-on-switch logic)
  // Next/Previous already drive — selecting a track is nothing more than
  // moving that same index directly instead of by ±1.
  const selectTrack = (trackId: string) => {
    const index = tracks.findIndex((track) => track.id === trackId)
    if (index === -1) return
    invalidateCompletion()
    // Picking a row is a deliberate "play this song" action, so it always
    // plays (Next/Previous instead keep whatever play/pause state was
    // already there). `ensureStarted` runs inside this same click, like
    // Play's own handler, so the waveform analyser can start.
    waveformAnalyser.ensureStarted(navigator.userActivation?.isActive === true)
    if (trackId === currentTrack.id) {
      // Already the current track: no reload, no history entry — just
      // make sure it's playing.
      if (!audio.hasPlaybackIntent()) audio.play()
      return
    }
    // While Shuffle is on, record where playback actually came from
    // (matching every other navigation path — Next, Previous, and the
    // auto-advance-on-`ended` effect above — per this feature's own
    // "all navigation paths use consistent behavior" requirement), so a
    // later Previous can back out of a manual jump the same way it backs
    // out of a shuffled Next.
    //
    // The just-selected track is also pulled out of the *pending* shuffle
    // queue here — it was left in place until now, which could let Next
    // immediately re-select the very track the user just manually chose
    // (a real duplicate in a small playlist: pick Track 3 by hand, press
    // Next, land right back on Track 3 because it was still sitting in
    // the queue). `filter` rather than a full reshuffle keeps every other
    // still-pending track in its already-decided order (this feature's
    // own "keep the remaining shuffled order intact rather than rebuild
    // the whole cycle" requirement) — removing one entry from an existing
    // permutation can't disturb the relative order of the rest. At most
    // one occurrence of `index` can ever be in the queue (it's built from
    // a permutation of every track index), so this never removes more
    // than the one real duplicate risk.
    if (isShuffleOn) {
      setShuffleHistory((history) => [...history, currentTrackIndex])
      setShuffleQueue((queue) => queue.filter((queuedIndex) => queuedIndex !== index))
    }
    audio.resumeOnNextTrack()
    setCurrentTrackIndex(index)
  }

  return (
    // Mobile: top-aligned, one screen tall (`100svh`, the stable small
    // viewport, so the layout doesn't jump with the browser toolbar) — the
    // compact mobile Player is sized to fit above the fixed Up Next peek.
    // The top padding adds the top safe-area inset (notch / status area;
    // 0 where there is none). Desktop keeps its centered 1024px-minimum
    // frame and plain 24px padding.
    <main className="relative flex min-h-[100svh] items-start justify-center overflow-hidden bg-bg-base p-[24px] pt-[calc(24px_+_env(safe-area-inset-top))] player-wide:min-h-[max(100dvh,var(--spacing-frame-h-lg))] player-wide:items-center player-wide:pt-[24px]">
      <div role="status" className="sr-only">
        {gestureActivationFailed ? t.player.gestures.activationFailed : ""}
      </div>
      <AppBackground
        playerLayout
        mobileGlows={accent?.backgroundGlows.mobile}
        desktopGlows={accent?.backgroundGlows.desktop}
      />
      <div className="relative flex w-full max-w-[382px] flex-col gap-[24px] rounded-[24px] backdrop-blur-[20px] player-wide:max-w-[1242px] player-wide:gap-[64px] player-wide:border-[1.5px] player-wide:border-[rgba(255,255,255,0.12)] player-wide:bg-[rgba(118,118,118,0.08)] player-wide:p-[64px]">
        <p
          role="status"
          className={
            playbackMessage ? "text-center text-sm text-white player-wide:-mb-[48px]" : "sr-only"
          }
        >
          {playbackMessage}
        </p>
        {/* ---------- Mobile (below `player-wide`) ---------- */}
        {/* Compact closed-state Player (mobile reference, first screen): logo,
            artwork, track info, waveform, transport + volume, then the vibe /
            gesture triggers, 16px apart. The Up Next sheet is `fixed` and
            portaled (no space in this flow), so the bottom padding reserves
            its collapsed peek plus a 16px gap (minus `<main>`'s own 24px).
            Logo, artwork edge/glow, Play and volume use the same mood palette
            and liquid treatments as Desktop.
            The artwork is landscape, at the desktop artwork's own 479:342
            (~1.4:1) ratio. Its *height* is the one flexible item, so the
            whole stack fits one screen: 100svh minus everything else —
            608px = 24 top + 22 logo + 59 track info + 71 waveform + 132
            controls + 48 triggers + 5 × 16 gaps + 8 extra logo → artwork
            space (`mt-[8px]`, 24px total) + 164 bottom — and minus
            both safe-area insets. Width follows from that height × 1.4,
            never wider than the column; 220px minimum. The result is then
            scaled to 92% so the artwork is less dominant; part of the
            height that frees goes to a larger logo → artwork gap
            (`mt-[15px]`, 31px total — 7px beyond the 8 budgeted above), the
            rest lets the stack end a little higher.
            The bottom padding also adds the bottom safe-area inset, matching
            the sheet's own inset-aware peek. */}
        <div
          className="flex w-full flex-col items-center gap-[16px] player-wide:hidden"
          style={{
            paddingBottom: `calc(${PEEK_HEIGHT_PX + 16 - 24}px + env(safe-area-inset-bottom))`,
          }}
        >
          <div className="flex w-full items-center justify-between">
            <MoodPlayerLogo onClick={onLogoClick} accent={accent} liquid={liquid} playerLayout />
          </div>

          <div
            className="relative mt-[15px] shrink-0 overflow-hidden rounded-[16px]"
            style={{
              width:
                "calc(clamp(220px, calc((100svh - 608px - env(safe-area-inset-top) - env(safe-area-inset-bottom)) * 479 / 342), 100%) * 0.92)",
              aspectRatio: "479 / 342",
              boxShadow: `0 0 20px 0 color-mix(in oklab, ${liquid.mid} 22%, transparent)`,
            }}
          >
            <img
              src={currentTrack.artwork}
              alt=""
              className="absolute inset-0 size-full object-cover"
              style={{
                objectPosition: currentTrack.artworkPositionMobile ?? ARTWORK_POSITION_DEFAULT,
              }}
            />
            <span
              aria-hidden="true"
              style={{ ...artworkRingStyle(undefined, "1px"), ...liquidVars(liquid) }}
              className="liquid-soft liquid-soft--ring pointer-events-none absolute inset-0 rounded-[16px]"
            />
          </div>

          <div className="flex w-full flex-col items-center gap-[8px] text-center tracking-[-0.2px]">
            <h1
              data-screen-heading
              tabIndex={-1}
              className="w-full truncate text-[24px] font-medium leading-[1.2] text-white"
            >
              {currentTrack.title}
            </h1>
            <p className="w-full text-[16px] font-light leading-[1.4] text-[#cfcfcf]">
              {currentTrack.artist}
            </p>
          </div>

          <PlayerWaveform
            progress={waveformProgress}
            elapsedLabel={elapsedLabel}
            durationLabel={durationLabel}
            accent={accent}
            analyser={waveformAnalyser}
            currentTime={audio.currentTime}
            duration={audio.duration}
            onSeek={audio.seekTo}
          />

          <PlayerControls
            accent={accent}
            spectrum={spectrum}
            liquid={liquid}
            isPlaying={showPause}
            onTogglePlay={handleTogglePlay}
            playDisabled={playDisabled}
            volume={volume}
            onVolumeChange={handleVolumeChange}
            onPrevious={handleTransportPrevious}
            previousDisabled={previousDisabled}
            onNext={handleTransportNext}
            nextDisabled={nextDisabled}
            isShuffleOn={isShuffleOn}
            onToggleShuffle={handleToggleShuffle}
            isRepeatOn={isRepeatOn}
            onToggleRepeat={handleToggleRepeat}
          />

          <MobilePlayerTriggers
            activeMood={activeMood}
            onMoodSelect={handleMoodSelect}
            gesturesOn={gesturesOn}
            onGesturesChange={setGesturesOn}
            palette={liquid}
          />

          <MobileUpNextSheet
            mood={moodName}
            tracks={tracks}
            currentTrackId={currentTrack.id}
            accent={accent}
            spectrum={spectrum}
            onSelectTrack={selectTrack}
          />
        </div>

        {/* ---------- Desktop (`player-wide` and up) ---------- */}
        {/* Figma node `549:1147`: header, then one 715px row of three zones —
            Now Playing (479px) · Up Next (479px) · utility rail (108px),
            24px apart (479 + 24 + 479 + 24 + 108 = this card's 1114px
            content width). Every piece is the same component/handler the
            previous Desktop layout used; only placement changed. The mood
            selector moved from the header into the rail's Choose Vibe card,
            and the gesture panel moved into the rail. */}
        <div className="hidden w-full flex-col gap-[64px] player-wide:flex">
          <div className="flex w-full items-center justify-between">
            <MoodPlayerLogo onClick={onLogoClick} accent={accent} liquid={liquid} playerLayout />
          </div>

          <div className="flex w-full items-start gap-[24px]">
            {/* A. Now Playing — Figma `549:1164`: artwork 479×342, then
                title/artist, waveform (+36px), transport (+29px) and
                volume (+28px, inside `PlayerControls`) — 715px in total,
                level with the Up Next panel and the rail. */}
            <div className="flex w-[479px] shrink-0 flex-col gap-[31px]">
              <div
                className="relative h-[342px] w-full shrink-0 overflow-hidden rounded-[24px]"
                style={{
                  boxShadow: `0 0 20px 0 color-mix(in oklab, ${liquid.mid} 22%, transparent)`,
                }}
              >
                <img
                  src={currentTrack.artwork}
                  alt=""
                  className="absolute inset-0 size-full object-cover"
                  style={{
                    objectPosition: currentTrack.artworkPositionDesktop ?? ARTWORK_POSITION_DEFAULT,
                  }}
                />
                {/* Secondary tier of the desktop gradient hierarchy: a thin
                    1px edge in Play's palette (`.liquid-soft--ring`: 50%
                    opacity, slower 16s drift) plus a static, soft 20px halo
                    in the same palette's `mid` at 22% — refracted light,
                    well below Play. */}
                <span
                  aria-hidden="true"
                  style={{ ...artworkRingStyle(undefined, "1px"), ...liquidVars(liquid) }}
                  className="liquid-soft liquid-soft--ring pointer-events-none absolute inset-0 rounded-[24px]"
                />
              </div>

              <div className="flex w-full flex-col items-center">
                <div className="flex w-full flex-col items-center gap-[12px] text-center tracking-[-0.2px]">
                  <h1
                    data-screen-heading
                    tabIndex={-1}
                    className="w-full text-[36px] font-medium leading-[1.2] text-white"
                  >
                    {currentTrack.title}
                  </h1>
                  <p className="w-full text-[20px] font-light leading-[1.4] text-[#cfcfcf]">
                    {currentTrack.artist}
                  </p>
                </div>

                <div className="mt-[36px] w-full">
                  <PlayerWaveform
                    progress={waveformProgress}
                    elapsedLabel={elapsedLabel}
                    durationLabel={durationLabel}
                    accent={accent}
                    analyser={waveformAnalyser}
                    currentTime={audio.currentTime}
                    duration={audio.duration}
                    onSeek={audio.seekTo}
                  />
                </div>

                <div className="mt-[29px] w-full">
                  <PlayerControls
                    layout="wide"
                    spectrum={spectrum}
                    liquid={liquid}
                    accent={accent}
                    isPlaying={showPause}
                    onTogglePlay={handleTogglePlay}
                    playDisabled={playDisabled}
                    volume={volume}
                    onVolumeChange={handleVolumeChange}
                    onPrevious={handleTransportPrevious}
                    previousDisabled={previousDisabled}
                    onNext={handleTransportNext}
                    nextDisabled={nextDisabled}
                    isShuffleOn={isShuffleOn}
                    onToggleShuffle={handleToggleShuffle}
                    isRepeatOn={isRepeatOn}
                    onToggleRepeat={handleToggleRepeat}
                  />
                </div>
              </div>
            </div>

            {/* B. Up Next — Figma `549:1243`, 479×715 (sized in `UpNextPanel`). */}
            <UpNextPanel
              mood={moodName}
              tracks={tracks}
              currentTrackId={currentTrack.id}
              accent={accent}
              spectrum={spectrum}
              onSelectTrack={selectTrack}
            />

            {/* C. Utility rail — Figma `549:1330`: Choose Vibe (108×172) and
                Gesture Control (fills the rest), 12px apart. */}
            <div className="flex h-[715px] w-[108px] shrink-0 flex-col gap-[12px]">
              <ChooseVibeCard activeMood={activeMood} onSelect={handleMoodSelect} accent={accent} />
              <div className="min-h-0 w-full flex-1">
                <GestureControlsPanel
                  variant="rail"
                  palette={liquid}
                  enabled={gesturesOn}
                  onEnabledChange={setGesturesOn}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  )
}
