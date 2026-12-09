import { useEffect, useRef, useState, type SetStateAction } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { formatPlaybackTime, usePlayerAudio } from "./usePlayerAudio"

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <T>(callback: T) => callback,
  useEffect: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
}))

function deferredPlay() {
  let resolve!: () => void
  let reject!: (error: DOMException) => void
  const promise = new Promise<void>((fulfill, fail) => {
    resolve = fulfill
    reject = fail
  })
  return {
    promise,
    resolve,
    async fail(name: string) {
      reject(new DOMException("Test playback rejection", name))
      await promise.catch(() => {})
    },
  }
}

class TestAudio extends EventTarget {
  static HAVE_FUTURE_DATA = 3
  paused = true
  ended = false
  readyState = TestAudio.HAVE_FUTURE_DATA
  error: MediaError | null = null
  volume = 1
  duration = NaN
  currentTime = 0
  preload = ""
  attempts: ReturnType<typeof deferredPlay>[] = []
  constructor(public src = "") {
    super()
  }

  play = vi.fn(() => {
    const attempt = deferredPlay()
    this.attempts.push(attempt)
    this.paused = false
    return attempt.promise
  })

  pause = vi.fn(() => {
    this.paused = true
  })

  started(index: number) {
    this.dispatchEvent(new Event("play"))
    this.dispatchEvent(new Event("playing"))
    this.attempts[index].resolve()
  }
}

let cleanup: (() => void) | undefined

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

function mount(initial = "first.mp3") {
  vi.stubGlobal("Audio", TestAudio)
  vi.stubGlobal("HTMLMediaElement", TestAudio)
  const refs: Array<{ current: unknown }> = []
  const states: unknown[] = []
  const writes = vi.fn()
  let src: string | undefined = initial

  function render(runEffects = false) {
    let refIndex = 0
    let stateIndex = 0
    const effects: Array<Parameters<typeof useEffect>[0]> = []
    vi.mocked(useRef).mockImplementation((value) => (refs[refIndex++] ??= { current: value }))
    vi.mocked(useState).mockImplementation((value?: unknown) => {
      const index = stateIndex++
      if (!(index in states)) states[index] = value
      return [
        states[index],
        (update: SetStateAction<unknown>) => {
          writes()
          states[index] = typeof update === "function" ? update(states[index]) : update
        },
      ]
    })
    vi.mocked(useEffect).mockImplementation((effect) => {
      effects.push(effect)
    })
    const audio = usePlayerAudio(src)
    if (runEffects) {
      const disposals = effects.map((effect) => effect())
      cleanup = () => disposals.forEach((dispose) => dispose?.())
    }
    return audio
  }

  render(true)
  return {
    audio: render,
    element: () => render().getAudioElement() as unknown as TestAudio,
    writes,
    unmount() {
      cleanup?.()
      cleanup = undefined
    },
    select(next: string | undefined) {
      cleanup?.()
      src = next
      render(true)
    },
  }
}

describe("Player audio boundaries", () => {
  it("keeps the duration fallback until finite metadata arrives and resets it on source change", () => {
    const player = mount()
    const media = player.element()
    expect(player.audio().duration).toBe(0)
    for (const duration of [NaN, Infinity]) {
      media.duration = duration
      media.dispatchEvent(new Event("loadedmetadata"))
      expect(player.audio().duration).toBe(0)
    }
    media.duration = 123.4
    media.dispatchEvent(new Event("loadedmetadata"))
    expect(player.audio().duration).toBe(123.4)
    expect(formatPlaybackTime(player.audio().duration)).toBe("2:03")
    player.select("second.mp3")
    expect(player.audio().duration).toBe(0)
  })

  it.each([NaN, Infinity, -1])("formats invalid playback time %s as zero", (seconds) => {
    expect(formatPlaybackTime(seconds)).toBe("0:00")
  })

  it("ignores seeks without a source and clamps negative seeks on the existing element", () => {
    const player = mount("")
    player.writes.mockClear()
    player.audio().seekTo(10)
    expect(player.writes).not.toHaveBeenCalled()
    player.select("first.mp3")
    const media = player.element()
    player.audio().seekTo(12.5)
    expect(media.currentTime).toBe(12.5)
    expect(player.audio().currentTime).toBe(12.5)
    player.audio().seekTo(-5)
    expect(player.element()).toBe(media)
    expect(media.currentTime).toBe(0)
    expect(player.audio().currentTime).toBe(0)
  })

  it.each([
    [-0.25, 0],
    [1.25, 1],
  ])("clamps volume %s to %s and applies it to the next source", (requested, expected) => {
    const player = mount()
    player.audio().setVolume(requested)
    expect(player.audio().volume).toBe(expected)
    player.select("second.mp3")
    expect(player.element().volume).toBe(expected)
  })
})

describe("Player audio playback attempts", () => {
  it.each(["NotAllowedError", "AbortError"])(
    "leaves %s retryable on the same source",
    async (name) => {
      const player = mount()
      const element = player.element()
      expect(element.play).not.toHaveBeenCalled()
      player.audio().toggle()
      await element.attempts[0].fail(name)
      expect(player.audio().status).toBe("paused")
      expect(element.paused).toBe(true)
      expect(element.play).toHaveBeenCalledTimes(1)

      player.audio().toggle()
      element.started(1)
      expect(player.element()).toBe(element)
      expect(player.audio().status).toBe("playing")
    },
  )

  it("ignores rejection after rapid Play and intentional Pause", async () => {
    const player = mount()
    const element = player.element()
    player.audio().toggle()
    player.audio().toggle()
    expect(element.paused).toBe(true)
    element.dispatchEvent(new Event("pause"))
    player.writes.mockClear()
    await element.attempts[0].fail("AbortError")
    expect(player.writes).not.toHaveBeenCalled()
    expect(player.audio().status).toBe("paused")
    expect(element.play).toHaveBeenCalledTimes(1)
  })

  it.each(["toggle", "play"] as const)(
    "ignores an obsolete same-element rejection after newer %s",
    async (command) => {
      const player = mount()
      const element = player.element()
      player.audio().play()
      if (command === "toggle") player.audio().pause()
      player.audio()[command]()
      element.started(1)
      await element.attempts[0].fail("NotAllowedError")
      expect(player.audio().status).toBe("playing")
      expect(element.paused).toBe(false)
      expect(element.play).toHaveBeenCalledTimes(2)
    },
  )

  it.each([false, true])(
    "continues playback on replacement with prior playback started = %s",
    async (started) => {
      const player = mount()
      const first = player.element()
      player.audio().play()
      if (started) first.started(0)
      player.select("next.mp3")
      const next = player.element()
      expect(first.paused).toBe(true)
      expect(first.src).toBe("")
      expect(next.play).toHaveBeenCalledOnce()
      next.started(0)
      if (!started) await first.attempts[0].fail("NotAllowedError")
      first.dispatchEvent(new Event("error"))
      expect(player.audio().status).toBe("playing")
    },
  )

  it("keeps an intentionally paused replacement paused despite late fulfillment", async () => {
    const player = mount()
    const first = player.element()
    player.audio().play()
    player.audio().pause()
    player.select("next.mp3")
    first.attempts[0].resolve()
    await first.attempts[0].promise
    expect(player.element().play).not.toHaveBeenCalled()
    expect(player.element().paused).toBe(true)
  })

  it("preserves explicit resume for ended advancement", () => {
    const player = mount()
    player.element().ended = true
    player.element().dispatchEvent(new Event("ended"))
    expect(player.audio().status).toBe("ended")
    player.audio().resumeOnNextTrack()
    player.select("next.mp3")
    expect(player.element().play).toHaveBeenCalledOnce()
  })

  it.each(["reject", "fulfill"])(
    "ignores a promise that settles after unmount (%s)",
    async (outcome) => {
      const player = mount()
      const element = player.element()
      player.audio().play()
      player.unmount()
      player.writes.mockClear()
      if (outcome === "reject") await element.attempts[0].fail("NotAllowedError")
      else {
        element.attempts[0].resolve()
        await element.attempts[0].promise
      }
      expect(element.paused).toBe(true)
      expect(player.audio().getAudioElement()).toBeNull()
      expect(player.writes).not.toHaveBeenCalled()
    },
  )

  it.each(["unsupported", "media error", "media error on rejection", "missing"])(
    "retains terminal handling for %s and allows another track",
    async (failure) => {
      const player = mount()
      const element = player.element()
      if (failure === "missing") player.select(undefined)
      else {
        player.audio().play()
        if (failure === "unsupported") await element.attempts[0].fail("NotSupportedError")
        else {
          element.error = { code: 2 } as MediaError
          if (failure === "media error") element.dispatchEvent(new Event("error"))
          await element.attempts[0].fail("AbortError")
        }
        element.dispatchEvent(new Event("pause"))
      }
      expect(player.audio().status).toBe("error")
      player.audio().play()
      expect(element.play).toHaveBeenCalledTimes(failure === "missing" ? 0 : 1)

      player.select("next.mp3")
      const next = player.element()
      expect(next.play).not.toHaveBeenCalled()
      player.audio().toggle()
      next.started(0)
      expect(player.audio().status).toBe("playing")
    },
  )
})

describe("Player audio native playback state", () => {
  it("keeps startup pending until playing, even when the browser first waits for data", () => {
    const player = mount()
    const element = player.element()
    player.audio().toggle()
    expect(player.audio().hasPlaybackIntent()).toBe(true)
    element.readyState = 2
    element.dispatchEvent(new Event("play"))
    element.dispatchEvent(new Event("waiting"))
    expect(player.audio().status).toBe("pending")

    element.readyState = 3
    element.dispatchEvent(new Event("playing"))
    expect(player.audio().status).toBe("playing")
  })

  it("keeps playing on stalled, reports an actual interruption, and recovers on playing", () => {
    const player = mount()
    const element = player.element()
    player.audio().play()
    element.started(0)
    element.dispatchEvent(new Event("stalled"))
    element.dispatchEvent(new Event("waiting"))
    expect(player.audio().status).toBe("playing")

    element.readyState = 2
    element.dispatchEvent(new Event("waiting"))
    element.dispatchEvent(new Event("playing"))
    expect(player.audio().status).toBe("buffering")
    expect(player.audio().hasPlaybackIntent()).toBe(true)

    element.readyState = 3
    element.dispatchEvent(new Event("canplay"))
    expect(player.audio().status).toBe("buffering")
    element.dispatchEvent(new Event("playing"))
    expect(player.audio().status).toBe("playing")
  })

  it.each(["pending", "buffering"])(
    "can pause %s and ignores queued playback events",
    async (phase) => {
      const player = mount()
      const element = player.element()
      player.audio().play()
      element.dispatchEvent(new Event("play"))
      if (phase === "buffering") {
        element.dispatchEvent(new Event("playing"))
        element.readyState = 2
        element.dispatchEvent(new Event("waiting"))
      }
      expect(player.audio().status).toBe(phase)

      player.audio().toggle()
      expect(player.audio().hasPlaybackIntent()).toBe(false)
      element.dispatchEvent(new Event("play"))
      element.readyState = 3
      element.dispatchEvent(new Event("playing"))
      element.dispatchEvent(new Event("pause"))
      element.dispatchEvent(new Event("waiting"))
      await element.attempts[0].fail("AbortError")
      expect(player.audio().status).toBe("paused")
    },
  )

  it("ignores an old pause event while the new attempt is underway", () => {
    const player = mount()
    const element = player.element()
    player.audio().play()
    element.started(0)
    player.audio().pause()
    player.audio().play()
    element.dispatchEvent(new Event("play"))
    element.dispatchEvent(new Event("pause"))
    expect(player.audio().status).toBe("pending")
    expect(player.audio().hasPlaybackIntent()).toBe(true)
    element.started(1)
    expect(player.audio().status).toBe("playing")
  })

  it("carries buffering intent across replacement and rejects events from the previous element", () => {
    const player = mount()
    const first = player.element()
    player.audio().play()
    first.started(0)
    first.readyState = 2
    first.dispatchEvent(new Event("waiting"))
    expect(player.audio().status).toBe("buffering")
    player.select("next.mp3")

    const next = player.element()
    expect(next.play).toHaveBeenCalledOnce()
    next.dispatchEvent(new Event("play"))
    for (const event of ["play", "playing", "waiting", "pause", "ended", "error"]) {
      first.dispatchEvent(new Event(event))
    }
    expect(player.audio().status).toBe("pending")
    next.started(0)
    expect(player.audio().status).toBe("playing")
  })

  it("clears intent on native end or media failure", () => {
    const player = mount()
    const element = player.element()
    player.audio().play()
    element.started(0)
    element.ended = true
    element.dispatchEvent(new Event("ended"))
    expect(player.audio().status).toBe("ended")
    expect(player.audio().hasPlaybackIntent()).toBe(false)
    element.dispatchEvent(new Event("playing"))
    expect(player.audio().status).toBe("ended")

    player.select("next.mp3")
    player.audio().play()
    player.element().dispatchEvent(new Event("error"))
    player.element().dispatchEvent(new Event("playing"))
    expect(player.audio().status).toBe("error")
    expect(player.audio().hasPlaybackIntent()).toBe(false)
  })
})

describe("Playback completion ownership", () => {
  function finish(element: TestAudio) {
    element.paused = true
    element.ended = true
    element.dispatchEvent(new Event("ended"))
  }

  it("publishes one consumable completion for duplicate ended notifications", () => {
    const player = mount()
    finish(player.element())
    const { completion, consumeCompletion } = player.audio()
    if (completion === null) throw new Error("Expected a completion")
    expect(consumeCompletion(completion)).toBe(true)
    finish(player.element())
    expect(player.audio().completion).toBe(completion)
    expect(consumeCompletion(completion)).toBe(false)
  })

  it.each(["selection", "replacement", "unmount"])(
    "revokes accepted completion on %s",
    (action) => {
      const player = mount()
      const oldElement = player.element()
      finish(oldElement)
      const { completion, consumeCompletion, invalidateCompletion } = player.audio()
      if (completion === null) throw new Error("Expected a completion")
      if (action === "selection") invalidateCompletion()
      if (action === "replacement") player.select("next.mp3")
      if (action === "unmount") player.unmount()
      expect(consumeCompletion(completion)).toBe(false)
      finish(oldElement)
      expect(consumeCompletion(completion)).toBe(false)
      expect(player.audio().completion).toBe(completion)
    },
  )

  it("accepts a fresh completion after replaying the same element", () => {
    const player = mount()
    const element = player.element()
    finish(element)
    const first = player.audio().completion
    player.audio().play()
    element.ended = false
    element.started(0)
    finish(element)
    const { completion, consumeCompletion } = player.audio()
    expect(player.element()).toBe(element)
    expect(completion).not.toBe(first)
    if (completion === null) throw new Error("Expected a completion")
    expect(consumeCompletion(completion)).toBe(true)
  })
})
