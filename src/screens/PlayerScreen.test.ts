import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import PlayerScreen from "./PlayerScreen"
import ChooseVibeCard from "../components/player/ChooseVibeCard"
import PlayerControls from "../components/player/PlayerControls"
import UpNextPanel from "../components/player/UpNextPanel"
import MobilePlayerTriggers from "../components/player/MobilePlayerTriggers"
import { useGestureControls, type GestureControlStatus } from "../gestures/useGestureControls"
import { copy } from "../content/copy"
import { playlistForMood } from "../data/playerTrack"
import type { MoodId } from "../data/moods"

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: vi.fn(),
  useEffect: vi.fn(),
  useLayoutEffect: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
}))
vi.mock("../hooks/useWaveformAnalyser", () => ({
  useWaveformAnalyser: () => ({ ensureStarted() {}, resumeExisting() {} }),
}))
vi.mock("../gestures/useGestureControls", () => ({
  GESTURE_FAILURE_STATUSES: ["denied", "unavailable", "error"],
  useGestureControls: vi.fn(),
}))

type Effect = Parameters<typeof useEffect>[0]
type Dependencies = Parameters<typeof useEffect>[1]

function dependenciesChanged(previous: Dependencies, next: Dependencies) {
  return (
    !previous ||
    !next ||
    previous.length !== next.length ||
    next.some((value, index) => !Object.is(value, previous[index]))
  )
}

let unmountPlayer: (() => void) | undefined

afterEach(() => {
  unmountPlayer?.()
  unmountPlayer = undefined
  vi.resetAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function findProps<P>(tree: ReactNode, type: ReactElement<P>["type"]): P | undefined {
  if (!isValidElement<{ children?: ReactNode }>(tree)) return undefined
  if (tree.type === type) return tree.props as P
  for (const child of Children.toArray(tree.props.children)) {
    const props = findProps<P>(child, type)
    if (props) return props
  }
}

class TestAudio extends EventTarget {
  static latest: TestAudio
  static HAVE_FUTURE_DATA = 3
  paused = true
  ended = false
  readyState = TestAudio.HAVE_FUTURE_DATA
  currentTime = 0
  error: MediaError | null = null
  volume = 1

  constructor(public src = "") {
    super()
    if (src) TestAudio.latest = this
  }

  play() {
    this.paused = false
    this.ended = false
    this.dispatchEvent(new Event("play"))
    return Promise.resolve()
  }

  pause() {
    this.paused = true
  }

  finish() {
    this.paused = true
    this.ended = true
    this.dispatchEvent(new Event("ended"))
  }
}

// Run the real screen and audio hook together, batching user and media
// updates before rendering and flushing layout and passive effects.
function mountPlayer(initialMood: MoodId = "happy") {
  const state: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const callbacks: Array<{ callback: Function; deps: Dependencies }> = []
  const effects: Array<{ deps: Dependencies; cleanup?: ReturnType<Effect> }> = []
  const pendingEffects: Array<() => void> = []
  const pendingLayoutEffects: Array<() => void> = []
  let stateIndex = 0
  let refIndex = 0
  let callbackIndex = 0
  let effectIndex = 0
  let dirty = true
  let tree: ReactNode
  let mood: MoodId = initialMood
  let gestureStatus: GestureControlStatus = "off"
  vi.mocked(useGestureControls).mockImplementation(() => ({ status: gestureStatus }))

  vi.mocked(useState).mockImplementation((initial?: unknown) => {
    const index = stateIndex++
    if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial
    return [
      state[index],
      (update: unknown) => {
        const next = typeof update === "function" ? update(state[index]) : update
        if (!Object.is(state[index], next)) {
          state[index] = next
          dirty = true
        }
      },
    ]
  })
  vi.mocked(useRef).mockImplementation((initial) => (refs[refIndex++] ??= { current: initial }))
  vi.mocked(useCallback).mockImplementation((callback, deps) => {
    const index = callbackIndex++
    const previous = callbacks[index]
    if (!previous || dependenciesChanged(previous.deps, deps)) callbacks[index] = { callback, deps }
    return callbacks[index].callback
  })
  function scheduleEffect(effect: Effect, deps: Dependencies, queue: Array<() => void>) {
    const index = effectIndex++
    const previous = effects[index]
    if (!previous || dependenciesChanged(previous.deps, deps)) {
      queue.push(() => {
        previous?.cleanup?.()
        effects[index] = { deps, cleanup: effect() }
      })
    }
  }
  vi.mocked(useEffect).mockImplementation((effect, deps) =>
    scheduleEffect(effect, deps, pendingEffects),
  )
  vi.mocked(useLayoutEffect).mockImplementation((effect, deps) =>
    scheduleEffect(effect, deps, pendingLayoutEffects),
  )
  vi.stubGlobal("Audio", TestAudio)
  vi.stubGlobal("HTMLMediaElement", TestAudio)
  vi.stubGlobal("window", { matchMedia: () => new EventTarget() })
  unmountPlayer = () => effects.forEach(({ cleanup }) => cleanup?.())

  function flush() {
    for (let renders = 0; dirty; renders++) {
      if (renders === 15) throw new Error("Player did not settle")
      dirty = false
      stateIndex = refIndex = callbackIndex = effectIndex = 0
      tree = PlayerScreen({ mood, onLogoClick() {} })
      if (dirty) {
        pendingLayoutEffects.length = pendingEffects.length = 0
        continue
      }
      for (const effect of pendingLayoutEffects.splice(0)) effect()
      for (const effect of pendingEffects.splice(0)) effect()
    }
  }

  flush()
  return {
    flush,
    setGestureStatus(next: GestureControlStatus) {
      gestureStatus = next
      dirty = true
      flush()
    },
    get gestureTrigger() {
      return findProps<ComponentProps<typeof MobilePlayerTriggers>>(tree, MobilePlayerTriggers)!
    },
    get announcement() {
      const main = findProps<{ children: ReactNode }>(tree, "main")
      const status = Children.toArray(main?.children)[0]
      return isValidElement<{ role: string; children: ReactNode }>(status)
        ? status.props
        : undefined
    },
    get playbackStatus() {
      const main = findProps<{ children: ReactNode }>(tree, "main")
      const container = Children.toArray(main?.children)[2]
      const status = findProps<{ role: string; className: string; children: ReactNode }>(
        container,
        "p",
      )
      return status
    },
    setMood(next: MoodId) {
      mood = next
      dirty = true
    },
    get queue() {
      return findProps<ComponentProps<typeof UpNextPanel>>(tree, UpNextPanel)!
    },
    get controls() {
      return findProps<ComponentProps<typeof PlayerControls>>(tree, PlayerControls)!
    },
    get vibe() {
      return findProps<ComponentProps<typeof ChooseVibeCard>>(tree, ChooseVibeCard)!
    },
    get media() {
      return TestAudio.latest
    },
    finish() {
      TestAudio.latest.finish()
      flush()
    },
  }
}

const happy = playlistForMood("happy")

it("announces gesture failure after the switch turns off and clears the message on retry", () => {
  const player = mountPlayer()
  player.gestureTrigger.onGesturesChange(true)
  player.setGestureStatus("starting")
  expect(player.announcement?.children).toBe("")

  player.setGestureStatus("denied")
  expect(player.gestureTrigger.gesturesOn).toBe(false)
  player.setGestureStatus("off")
  expect(player.announcement).toMatchObject({
    role: "status",
    children: copy.player.gestures.activationFailed,
  })

  player.gestureTrigger.onGesturesChange(true)
  player.setGestureStatus("starting")
  expect(player.announcement?.children).toBe("")
})

it("announces a retryable playback rejection and clears it on successful same-source retry", async () => {
  const player = mountPlayer()
  const { media } = player
  expect(player.playbackStatus).toMatchObject({ role: "status", children: "" })
  vi.spyOn(media, "play").mockRejectedValueOnce(new DOMException("", "NotAllowedError"))
  player.controls.onTogglePlay()
  await Promise.resolve()
  player.flush()
  expect(player.playbackStatus).toMatchObject({
    role: "status",
    children: copy.player.playbackRetry,
  })
  expect(player.playbackStatus?.className).not.toBe("sr-only")
  expect(player.controls.playDisabled).toBe(false)

  player.controls.onTogglePlay()
  media.dispatchEvent(new Event("playing"))
  player.flush()
  expect(player.media).toBe(media)
  expect(player.playbackStatus).toMatchObject({ role: "status", children: "" })
})

it("keeps source and gesture errors independent and clears the source error when changing tracks", () => {
  const player = mountPlayer()
  player.gestureTrigger.onGesturesChange(true)
  player.setGestureStatus("denied")
  player.media.dispatchEvent(new Event("error"))
  player.flush()
  expect(player.playbackStatus).toMatchObject({
    role: "status",
    children: copy.player.playbackUnavailable,
  })
  expect(player.playbackStatus?.className).not.toBe("sr-only")
  expect(player.controls.playDisabled).toBe(true)

  player.gestureTrigger.onGesturesChange(true)
  player.setGestureStatus("starting")
  expect(player.announcement?.children).toBe("")
  expect(player.playbackStatus?.children).toBe(copy.player.playbackUnavailable)

  player.setGestureStatus("denied")
  player.controls.onNext?.()
  player.flush()
  expect(player.controls.playDisabled).toBe(false)
  expect(player.playbackStatus?.children).toBe("")
  expect(player.announcement?.children).toBe(copy.player.gestures.activationFailed)
})

it("does not announce aborted or obsolete playback attempts", async () => {
  const player = mountPlayer()
  vi.spyOn(player.media, "play").mockRejectedValueOnce(new DOMException("", "AbortError"))
  player.controls.onTogglePlay()
  await Promise.resolve()
  player.flush()
  expect(player.playbackStatus?.children).toBe("")

  let reject!: (reason: DOMException) => void
  vi.spyOn(player.media, "play").mockImplementationOnce(
    () =>
      new Promise<void>((_, rejectAttempt) => {
        reject = rejectAttempt
      }),
  )
  player.controls.onTogglePlay()
  player.controls.onNext?.()
  player.flush()
  reject(new DOMException("", "NotAllowedError"))
  await Promise.resolve()
  player.flush()
  expect(player.controls.playDisabled).toBe(false)
  expect(player.playbackStatus?.children).toBe("")
})

it.each([false, true])(
  "restarts past three seconds without replacing the audio (active: %s)",
  (active) => {
    const player = mountPlayer()
    player.controls.onNext?.()
    player.flush()
    const media = player.media
    if (active) {
      player.controls.onTogglePlay()
      media.dispatchEvent(new Event("playing"))
    }
    media.currentTime = 3.01
    media.dispatchEvent(new Event("timeupdate"))
    player.flush()
    player.controls.onPrevious?.()
    player.flush()
    expect(player.queue.currentTrackId).toBe(happy[1].id)
    expect(player.media).toBe(media)
    expect(media.currentTime).toBe(0)
    expect(media.paused).toBe(!active)

    media.currentTime = 3
    media.dispatchEvent(new Event("timeupdate"))
    player.flush()
    player.controls.onPrevious?.()
    player.flush()
    expect(player.queue.currentTrackId).toBe(happy[0].id)
    expect(player.media).not.toBe(media)
    expect(player.media.paused).toBe(!active)
  },
)

it("disables Previous with empty shuffle history until the current track can restart", () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5)
  const player = mountPlayer()
  player.controls.onToggleShuffle?.()
  player.flush()
  const media = player.media
  media.currentTime = 3
  media.dispatchEvent(new Event("timeupdate"))
  player.flush()
  expect(player.controls.previousDisabled).toBe(true)

  media.currentTime = 3.01
  media.dispatchEvent(new Event("timeupdate"))
  player.flush()
  expect(player.controls.previousDisabled).toBe(false)
  player.controls.onPrevious?.()
  player.flush()
  expect(player.media).toBe(media)
  expect(player.queue.currentTrackId).toBe(happy[0].id)
  expect(media.currentTime).toBe(0)
  expect(player.controls.previousDisabled).toBe(true)
})

it.each(["happy", "melancholic", "chill"] as const)(
  "loads the %s playlist and starts at its first track on initial handoff",
  (mood) => {
    const player = mountPlayer(mood)
    const tracks = playlistForMood(mood)
    expect(player.queue.tracks).toEqual(tracks)
    expect(player.queue.currentTrackId).toBe(tracks[0].id)
  },
)

describe("Player completion transitions", () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])("preserves manual Next at the final track (Repeat: %s, active: %s)", (repeat, active) => {
    const player = mountPlayer()
    if (repeat) player.controls.onToggleRepeat?.()
    player.queue.onSelectTrack?.(happy.at(-1)!.id)
    player.flush()
    if (!active) {
      player.controls.onTogglePlay()
      player.flush()
    }
    const media = player.media
    expect(media.paused).toBe(!active)
    expect(player.controls.nextDisabled).toBe(!repeat)

    player.controls.onNext?.()
    player.flush()

    expect(player.queue.currentTrackId).toBe((repeat ? happy[0] : happy.at(-1)!).id)
    expect(player.media.paused).toBe(!active)
    if (repeat) expect(player.media).not.toBe(media)
    else expect(player.media).toBe(media)
  })

  it("advances once despite duplicate ended events and routine time updates", () => {
    const player = mountPlayer()
    player.media.finish()
    player.media.finish()
    player.flush()
    expect(player.queue.currentTrackId).toBe(happy[1].id)
    player.media.currentTime = 1
    player.media.dispatchEvent(new Event("timeupdate"))
    player.flush()
    expect(player.queue.currentTrackId).toBe(happy[1].id)
  })

  it.each([0, 3])("preserves explicit queue selection at index %i during completion", (index) => {
    const player = mountPlayer()
    player.media.finish()
    player.queue.onSelectTrack?.(happy[index].id)
    player.flush()
    expect(player.queue.currentTrackId).toBe(happy[index].id)
  })

  it.each(["control", "prop"])("does not advance a replacement mood selected by %s", (action) => {
    const player = mountPlayer()
    player.media.finish()
    if (action === "control") player.vibe.onSelect("chill")
    else player.setMood("chill")
    player.flush()
    expect(player.queue.currentTrackId).toBe(playlistForMood("chill")[0].id)
  })

  it.each(["onNext", "onPrevious"] as const)(
    "gives %s priority over a pending completion",
    (action) => {
      const player = mountPlayer()
      player.queue.onSelectTrack?.(happy[1].id)
      player.flush()
      player.media.finish()
      player.controls[action]?.()
      player.flush()
      expect(player.queue.currentTrackId).toBe(happy[action === "onNext" ? 2 : 0].id)
    },
  )

  it.each([false, true])("preserves final-track handling with Repeat = %s", (repeat) => {
    const player = mountPlayer()
    if (repeat) player.controls.onToggleRepeat?.()
    player.queue.onSelectTrack?.(happy.at(-1)!.id)
    player.flush()
    player.finish()
    expect(player.queue.currentTrackId).toBe((repeat ? happy[0] : happy.at(-1)!).id)
    expect(player.media.paused).toBe(!repeat)
  })

  it("advances a shuffled cycle, refills with Repeat, and preserves Previous history", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const player = mountPlayer()
    player.controls.onToggleShuffle?.()
    player.controls.onToggleRepeat?.()
    player.flush()
    const visited = new Set([player.queue.currentTrackId])
    for (let index = 1; index < happy.length; index++) {
      player.finish()
      expect(visited.has(player.queue.currentTrackId)).toBe(false)
      visited.add(player.queue.currentTrackId)
    }
    const last = player.queue.currentTrackId
    player.finish()
    expect(player.queue.currentTrackId).not.toBe(last)
    player.controls.onPrevious?.()
    player.flush()
    expect(player.queue.currentTrackId).toBe(last)
  })
})
