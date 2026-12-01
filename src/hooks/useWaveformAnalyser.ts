import { useCallback, useEffect, useRef } from "react"

/**
 * Drives `PlayerWaveform`'s real-audio reactivity from the Player's one
 * shared `<audio>` element (`usePlayerAudio`) via the Web Audio API. Lives
 * as its own hook — not inside `usePlayerAudio` itself, and not inside
 * `PlayerWaveform` — per Guidelines §7's architecture boundaries ("keep
 * audio playback logic and visualization logic cleanly separated"):
 * `usePlayerAudio` stays a plain `<audio>` element wrapper that has never
 * needed to know Web Audio exists, and this hook stays ignorant of pixels,
 * bar counts owned by the caller, or DOM refs — it only ever hands back
 * numbers.
 *
 * Ownership model: `PlayerScreen` calls this hook exactly once (matching
 * how it also owns exactly one `usePlayerAudio` — see that hook's own doc
 * comment on why one shared instance, not one per `PlayerControls` copy,
 * is what keeps the Mobile/Desktop trees in sync). This hook likewise owns
 * exactly one `AudioContext`/`AnalyserNode` pair for the whole screen, and
 * both `PlayerWaveform` copies (Mobile/Desktop) subscribe to the same
 * underlying analysis loop via `subscribe` below, so they always report
 * identical audio-reactive levels — never two independent analyses of the
 * same audio drifting apart.
 *
 * `AudioContext` creation/resume is deliberately *not* wired to a
 * `useEffect` reacting to `isPlaying` — that would create it the moment
 * React first commits `isPlaying: true`, an arbitrary tick or two after
 * the actual click, which some browsers' autoplay-gesture heuristics don't
 * reliably still count as "during a user gesture." `ensureStarted` below
 * is instead called directly, synchronously, from inside `PlayerScreen`'s
 * own Play/Pause click handler (see that file), the same call stack as
 * the user's real click — the one timing Guidelines §8/§12 actually
 * require ("resume should happen following the user's playback
 * interaction").
 */

const FFT_SIZE = 512
/** Out of `FFT_SIZE / 2` frequency bins, how many (from bin 0, the lowest
 *  frequencies `AnalyserNode` reports) count as "bass" for the global bass-
 *  boost multiplier below — at this codebase's real test tracks' typical
 *  44.1kHz sample rate, `FFT_SIZE / 2 = 256` bins span 0–22050Hz, so each
 *  bin is ~86Hz wide; the first 8 bins cover roughly 0–690Hz, the sub-bass/
 *  bass-and-low-mid range where a kick drum or bass line actually lives. */
const BASS_BIN_COUNT = 8
/** How much louder the *global* bass-boost multiplier can make every bar's
 *  own local energy — `1 + BASS_BOOST_STRENGTH` at maximum bass energy.
 *  Deliberately "moderately stronger" (requirement 6) rather than a
 *  multiple-times boost: bass beats should read as a clearly stronger
 *  pulse across the row, not a completely different animation. */
const BASS_BOOST_STRENGTH = 0.9
/** Per-frame interpolation factor while actively playing — how much of the
 *  gap between a bar's current smoothed level and this frame's freshly
 *  analysed target it closes each tick. Combined with the analyser's own
 *  `smoothingTimeConstant` below, this is what keeps movement "fluid and
 *  musical" (requirement 7) instead of jumping straight to each frame's
 *  raw value. */
const PLAYING_LERP_FACTOR = 0.22
/** Per-frame interpolation factor while paused/ended and easing back
 *  toward the resting level (`1`, i.e. each bar's own unmodified static
 *  height) — slower than `PLAYING_LERP_FACTOR` so the settle reads as a
 *  deliberate wind-down (requirement 10), not an abrupt stop. */
const SETTLE_LERP_FACTOR = 0.08
/** Once every bar's smoothed level is within this of the `1` resting
 *  level, the animation loop stops itself entirely (requirement 9: "run
 *  visualization updates only when useful") rather than continuing to
 *  spend a `requestAnimationFrame` a frame forever doing nothing visible. */
const SETTLE_EPSILON = 0.002

/** A bar's per-frame audio-reactive scale multiplier — `1` means "exactly
 *  this bar's own static resting height," matching the pre-existing look
 *  whenever nothing is playing. Below `1` for a quiet moment, above `1` for
 *  a loud/bassy one; `PlayerWaveform` multiplies its own static per-bar
 *  height fraction by this. */
export type WaveformFrameListener = (scales: readonly number[]) => void

export type WaveformAnalyserHandle = {
  /** Creates (once) and resumes the shared `AudioContext`/`AnalyserNode`,
   *  and (re)connects a `MediaElementAudioSourceNode` to whichever
   *  `<audio>` element `getAudioElement` currently reports — call this
   *  synchronously from a real click handler, never from an effect (see
   *  this file's own doc comment above). Safe to call on every Play/Pause
   *  click, including ones after the first: idempotent, and guards against
   *  ever creating a second `MediaElementAudioSourceNode` for an element
   *  this hook already wired (would throw — the DOM spec only allows one
   *  per element, ever). A missing `AudioContext` (very old browsers) is
   *  caught and turned into a silent no-op — `PlayerWaveform` simply never
   *  receives frames and stays at its static resting look, never a crash. */
  ensureStarted: (trustedActivation?: boolean) => void
  /** Recover an existing output graph without creating one. */
  resumeExisting: (trustedActivation?: boolean) => void
  /** Registers a per-frame listener; returns an unsubscribe function. Both
   *  `PlayerWaveform` copies (Mobile/Desktop) call this from their own
   *  mount effect. */
  subscribe: (listener: WaveformFrameListener) => () => void
}

function closeContext(context: AudioContext | null) {
  if (context && context.state !== "closed") {
    void context.close().catch(() => {})
  }
}

export function useWaveformAnalyser({
  getAudioElement,
  hasPlaybackIntent,
  src,
  isPlaying,
  barCount,
  reducedMotion,
  outputGain,
}: {
  /** `usePlayerAudio`'s own `getAudioElement` — read at call time, never
   *  stored, so this always sees whichever element is live *right now*. */
  getAudioElement: () => HTMLAudioElement | null
  hasPlaybackIntent: () => boolean
  /** The current track's own audio source — used only to key the effect
   *  that re-wires the source node when a track switch has swapped in a
   *  brand new `<audio>` element (see `usePlayerAudio`'s own doc comment:
   *  it recreates its element whenever `src` itself changes). Never read
   *  for any other purpose here. */
  src: string | undefined
  isPlaying: boolean
  barCount: number
  /** `prefers-reduced-motion` — per Guidelines §11/§15, this disables the
   *  continuous per-frame animation entirely rather than "reducing" it by
   *  degree: listeners simply never fire past the very first resting frame,
   *  leaving `PlayerWaveform`'s existing static bars (still fully useful —
   *  they still show real playback progress via color) untouched. */
  reducedMotion: boolean
  /** `0–1` gain applied *after* the analyser (source → analyser → gain →
   *  destination), so the waveform keeps analysing the unattenuated
   *  signal. `undefined` means the `<audio>` element's own `volume` already
   *  works (desktop, Android) — the gain stays at `1` and the graph is only
   *  built for the visualization, exactly as before. A number is passed
   *  only where `HTMLMediaElement.volume` is read-only (iOS WebKit — see
   *  `canSetMediaElementVolume`): once audio is routed through Web Audio,
   *  this gain is the only thing that can change its loudness there, so the
   *  graph is then also built under reduced motion (the animation loop
   *  itself stays off). */
  outputGain?: number
}): WaveformAnalyserHandle {
  const ownerRef = useRef<symbol | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const resumeAttemptRef = useRef<{ context: AudioContext; trusted: boolean } | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const gainRef = useRef<GainNode | null>(null)
  const outputGainRef = useRef(outputGain)
  outputGainRef.current = outputGain
  const sourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null)
  // Which element `sourceNodeRef` is already wired to — compared by
  // identity against `getAudioElement()` so a re-render/re-run that hands
  // back the *same* element never attempts a second
  // `createMediaElementSource` call on it (would throw).
  const wiredElementRef = useRef<HTMLAudioElement | null>(null)
  // A disconnected element can reappear without permitting a second source.
  const sourcesRef = useRef(new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>())

  // Typed `Uint8Array<ArrayBuffer>` (not the bare `Uint8Array` alias) to
  // match `AnalyserNode.getByteFrequencyData`'s own newer, more specific
  // `lib.dom.d.ts` signature — `new Uint8Array(n)` already produces a
  // real, non-shared `ArrayBuffer`-backed instance; this only narrows the
  // *type* to match what that call expects.
  const freqDataRef = useRef<Uint8Array<ArrayBuffer> | null>(null)
  // Persists across frames: each bar's own current smoothed scale
  // multiplier, lerped toward that frame's target every tick rather than
  // ever jumping straight to it.
  const smoothedScalesRef = useRef<number[]>([])
  const listenersRef = useRef<Set<WaveformFrameListener>>(new Set())
  const rafRef = useRef<number | null>(null)
  const isPlayingRef = useRef(isPlaying)
  isPlayingRef.current = isPlaying

  const barCountRef = useRef(barCount)
  barCountRef.current = barCount
  const reducedMotionRef = useRef(reducedMotion)
  reducedMotionRef.current = reducedMotion

  const notifyListeners = useCallback((scales: readonly number[]) => {
    for (const listener of listenersRef.current) listener(scales)
  }, [])

  // Resizes the shared scales array to the current `barCount`, filling any
  // newly-added slots at the `1` resting level — pulled out so every call
  // site (the animation loop, the reduced-motion branch, and a fresh
  // `subscribe`'s own immediate first frame) sees a correctly-sized array
  // instead of each reimplementing this same guard.
  const ensureScalesSized = useCallback(() => {
    const scales = smoothedScalesRef.current
    const barCountNow = barCountRef.current
    if (scales.length !== barCountNow) {
      const previousLength = scales.length
      scales.length = barCountNow
      scales.fill(1, previousLength)
    }
    return scales
  }, [])

  // Re-wires the `MediaElementAudioSourceNode` to whichever element is
  // currently live, but only once an `AudioContext` actually exists yet
  // (i.e. `ensureStarted` has already run at least once from a real click)
  // — this never itself creates the `AudioContext` on mount, preserving
  // the "only following a user interaction" requirement even though this
  // runs as a plain effect.
  const rewireSourceNode = useCallback(() => {
    const ctx = audioContextRef.current
    const analyser = analyserRef.current
    if (!ctx || ctx.state === "closed" || !analyser) return
    const audioEl = getAudioElement()
    if (wiredElementRef.current === audioEl) return
    sourceNodeRef.current?.disconnect()
    sourceNodeRef.current = null
    wiredElementRef.current = null
    if (!audioEl) return
    try {
      let source = sourcesRef.current.get(audioEl)
      if (!source) {
        source = ctx.createMediaElementSource(audioEl)
        sourcesRef.current.set(audioEl, source)
      }
      source.connect(analyser)
      sourceNodeRef.current = source
      wiredElementRef.current = audioEl
    } catch {
      // A media element already associated with a different graph cannot
      // be rebound here. Leave this graph unbound and let playback proceed.
    }
  }, [getAudioElement])

  useEffect(() => {
    rewireSourceNode()
  }, [rewireSourceNode, src])

  const stopLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const startLoop = useCallback(() => {
    if (rafRef.current !== null) return // already running
    let frameId: number
    const tick = () => {
      if (rafRef.current !== frameId) return
      const analyser = analyserRef.current
      const barCountNow = barCountRef.current
      const scales = ensureScalesSized()

      const playing = isPlayingRef.current
      let settled = true

      if (playing && analyser) {
        let data = freqDataRef.current
        if (!data || data.length !== analyser.frequencyBinCount) {
          data = new Uint8Array(analyser.frequencyBinCount)
          freqDataRef.current = data
        }
        analyser.getByteFrequencyData(data)

        let bassSum = 0
        const bassBins = Math.min(BASS_BIN_COUNT, data.length)
        for (let i = 0; i < bassBins; i++) bassSum += data[i]
        const bassEnergy = bassBins > 0 ? bassSum / bassBins / 255 : 0
        const bassBoost = 1 + bassEnergy * BASS_BOOST_STRENGTH

        const binsPerBar = data.length / barCountNow
        for (let bar = 0; bar < barCountNow; bar++) {
          const start = Math.floor(bar * binsPerBar)
          const end = Math.max(start + 1, Math.floor((bar + 1) * binsPerBar))
          let sum = 0
          for (let bin = start; bin < end; bin++) sum += data[bin]
          const localEnergy = sum / (end - start) / 255

          // Resting bars sit at `1`; quiet moments dip below it, loud/bassy
          // ones rise above it, clamped to a sane range so a very loud peak
          // still can't blow the bar out to an absurd multiple.
          const target = Math.min(1.9, Math.max(0.35, localEnergy * bassBoost * 1.9))
          scales[bar] += (target - scales[bar]) * PLAYING_LERP_FACTOR
          if (Math.abs(target - scales[bar]) > SETTLE_EPSILON) settled = false
        }
      } else {
        for (let bar = 0; bar < barCountNow; bar++) {
          scales[bar] += (1 - scales[bar]) * SETTLE_LERP_FACTOR
          if (Math.abs(1 - scales[bar]) > SETTLE_EPSILON) settled = false
        }
      }

      notifyListeners(scales)
      if (rafRef.current !== frameId) return

      if (!playing && settled) {
        // Snap exactly to `1` so floating-point residue never leaves a bar
        // permanently a hair off its own static height, then stop — the
        // next `ensureStarted`/play will restart this loop from a clean,
        // fully-settled state.
        scales.fill(1)
        rafRef.current = null
        notifyListeners(scales)
        return
      }

      rafRef.current = frameId = requestAnimationFrame(tick)
    }
    rafRef.current = frameId = requestAnimationFrame(tick)
  }, [notifyListeners, ensureScalesSized])

  const resumeExisting = useCallback((trustedActivation = false) => {
    const context = audioContextRef.current
    if (!context) return
    // Some browsers expose "interrupted" beyond the DOM type's states.
    const state: string = context.state
    if (state !== "suspended" && state !== "interrupted") return

    const pending = resumeAttemptRef.current
    if (pending?.context === context && (pending.trusted || !trustedActivation)) return

    // A trusted action may supersede a background attempt that never settles.
    // This changes application ownership, not the lifetime of the native call.
    const attempt = { context, trusted: trustedActivation }
    resumeAttemptRef.current = attempt
    const settle = () => {
      if (resumeAttemptRef.current === attempt) resumeAttemptRef.current = null
    }
    void context.resume().then(settle, settle)
  }, [])

  useEffect(() => {
    const owner = Symbol()
    ownerRef.current = owner
    return () => {
      if (ownerRef.current !== owner) return
      ownerRef.current = null
      stopLoop()

      const context = audioContextRef.current
      const source = sourceNodeRef.current
      const analyser = analyserRef.current
      const gain = gainRef.current
      audioContextRef.current = null
      resumeAttemptRef.current = null
      sourceNodeRef.current = null
      analyserRef.current = null
      gainRef.current = null
      wiredElementRef.current = null
      sourcesRef.current = new WeakMap()
      freqDataRef.current = null
      smoothedScalesRef.current = []
      listenersRef.current.clear()

      source?.disconnect()
      analyser?.disconnect()
      gain?.disconnect()
      closeContext(context)
    }
  }, [stopLoop])

  useEffect(() => {
    const owner = ownerRef.current
    let wasHidden = document.hidden
    const onVisibilityChange = () => {
      if (ownerRef.current !== owner) return
      const hidden = document.hidden
      const returned = wasHidden && !hidden
      wasHidden = hidden
      if (returned && hasPlaybackIntent()) resumeExisting()
    }
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => document.removeEventListener("visibilitychange", onVisibilityChange)
  }, [hasPlaybackIntent, resumeExisting])

  // Starts/stops the loop as playback starts/stops (requirement 9: run
  // only while useful) — `startLoop` itself keeps running a little past
  // `isPlaying` turning false so the settle-back animation (requirement
  // 10) can play out, then stops itself once settled.
  useEffect(() => {
    if (reducedMotion) {
      stopLoop()
      const scales = ensureScalesSized()
      scales.fill(1)
      notifyListeners(scales)
      return
    }
    // Whether `isPlaying` just turned true (real playback) or false (the
    // settle-back phase), `startLoop` is what should be running — it's a
    // no-op if already ticking, so no separate branch is needed for either
    // direction.
    startLoop()
    return undefined
  }, [isPlaying, reducedMotion, startLoop, stopLoop, notifyListeners, ensureScalesSized])

  // Keeps the output gain in step with the slider. A short time constant
  // (rather than an instant `.value` jump) avoids zipper clicks while
  // dragging.
  useEffect(() => {
    const ctx = audioContextRef.current
    const gain = gainRef.current
    if (!ctx || !gain) return
    gain.gain.setTargetAtTime(outputGain ?? 1, ctx.currentTime, 0.015)
  }, [outputGain])

  const ensureStarted = useCallback(
    (trustedActivation = false) => {
      if (ownerRef.current === null) return
      if (!audioContextRef.current) {
        if (reducedMotionRef.current && outputGainRef.current === undefined) return
        const AudioContextCtor =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        if (!AudioContextCtor) return // Web Audio unsupported — stay a no-op
        let ctx: AudioContext | null = null
        let analyser: AnalyserNode | null = null
        let gain: GainNode | null = null
        try {
          ctx = new AudioContextCtor()
          analyser = ctx.createAnalyser()
          analyser.fftSize = FFT_SIZE
          analyser.smoothingTimeConstant = 0.8
          gain = ctx.createGain()
          gain.gain.value = outputGainRef.current ?? 1
          analyser.connect(gain)
          gain.connect(ctx.destination)
        } catch {
          analyser?.disconnect()
          gain?.disconnect()
          closeContext(ctx)
          return
        }
        audioContextRef.current = ctx
        analyserRef.current = analyser
        gainRef.current = gain
      }
      resumeExisting(trustedActivation)
      rewireSourceNode()
    },
    [resumeExisting, rewireSourceNode],
  )

  const subscribe = useCallback(
    (listener: WaveformFrameListener) => {
      listenersRef.current.add(listener)
      // Hands the subscriber an immediate first frame (whatever the shared
      // loop's current levels already are) rather than leaving it at
      // whatever `PlayerWaveform`'s own initial static render assumed, in
      // case it's subscribing mid-playback (e.g. a resize crossing the
      // `lg` breakpoint remounts the other copy).
      listener(ensureScalesSized())
      return () => {
        listenersRef.current.delete(listener)
      }
    },
    [ensureScalesSized],
  )

  return { ensureStarted, resumeExisting, subscribe }
}
