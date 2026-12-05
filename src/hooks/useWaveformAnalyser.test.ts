import { useCallback, useEffect, useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useWaveformAnalyser } from "./useWaveformAnalyser"

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: vi.fn(),
  useEffect: vi.fn(),
  useRef: vi.fn(),
}))

function node() {
  return { connect: vi.fn(), disconnect: vi.fn() }
}

function mockWebAudio() {
  const contexts: TestContext[] = []
  const associatedElements = new WeakSet<HTMLAudioElement>()
  let failGain = false
  class TestContext {
    state: AudioContextState = "running"
    currentTime = 2
    destination = {}
    analyser = { ...node(), frequencyBinCount: 4, getByteFrequencyData: vi.fn() }
    gain = { ...node(), gain: { value: 1, setTargetAtTime: vi.fn() } }
    sources: ReturnType<typeof node>[] = []
    constructor() {
      contexts.push(this)
    }
    createAnalyser = vi.fn(() => this.analyser)
    createGain = vi.fn(() => {
      if (failGain) throw new Error("Gain unavailable")
      return this.gain
    })
    createMediaElementSource = vi.fn((element: HTMLAudioElement) => {
      if (associatedElements.has(element)) throw new Error("Element already associated")
      associatedElements.add(element)
      const source = node()
      this.sources.push(source)
      return source
    })
    resume = vi.fn(async () => {})
    close = vi.fn(async () => {
      this.state = "closed"
    })
  }
  vi.stubGlobal("window", { AudioContext: TestContext })
  return {
    contexts,
    setFailGain: (fail: boolean) => {
      failGain = fail
    },
  }
}

type Props = Parameters<typeof useWaveformAnalyser>[0]
type Setup = Parameters<typeof useEffect>[0]
type Deps = readonly unknown[] | undefined

function dependenciesChanged(previous: Deps, next: Deps) {
  return (
    !previous ||
    !next ||
    previous.length !== next.length ||
    next.some((value, index) => !Object.is(value, previous[index]))
  )
}

let unmount: (() => void) | undefined
afterEach(() => {
  unmount?.()
  unmount = undefined
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

function mountWaveform(options: Partial<Props> = {}) {
  const webAudio = mockWebAudio()
  const visibility = Object.assign(new EventTarget(), { hidden: false })
  const addListener = vi.spyOn(visibility, "addEventListener")
  const removeListener = vi.spyOn(visibility, "removeEventListener")
  vi.stubGlobal("document", visibility)
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback)
    return frameId
  })
  const cancelFrame = vi.fn((id: number) => frames.delete(id))
  vi.stubGlobal("cancelAnimationFrame", cancelFrame)

  const refs: Array<{ current: unknown }> = []
  const callbacks: Array<{ fn: unknown; deps: Deps }> = []
  const effects: Array<{ setup: Setup; deps: Deps; dispose: ReturnType<Setup> }> = []
  let element = {} as HTMLAudioElement | null
  let playbackIntended = false
  const props: Props = {
    getAudioElement: () => element,
    src: "first.mp3",
    isPlaying: false,
    barCount: 2,
    reducedMotion: false,
    hasPlaybackIntent: () => playbackIntended,
    ...options,
  }

  function render() {
    let refIndex = 0
    let callbackIndex = 0
    let effectIndex = 0
    const commit: Array<() => void> = []
    vi.mocked(useRef).mockImplementation((initial) => (refs[refIndex++] ??= { current: initial }))
    vi.mocked(useCallback).mockImplementation((fn, deps) => {
      const index = callbackIndex++
      const previous = callbacks[index]
      if (!previous || dependenciesChanged(previous.deps, deps)) callbacks[index] = { fn, deps }
      return callbacks[index].fn as typeof fn
    })
    vi.mocked(useEffect).mockImplementation((setup, deps) => {
      const index = effectIndex++
      const previous = effects[index]
      if (!previous || dependenciesChanged(previous.deps, deps)) {
        commit.push(() => {
          previous?.dispose?.()
          effects[index] = { setup, deps, dispose: setup() }
        })
      }
    })
    const handle = useWaveformAnalyser(props)
    commit.forEach((run) => run())
    return handle
  }

  const handle = render()
  unmount = () => effects.forEach(({ dispose }) => dispose?.())
  return {
    ...webAudio,
    handle,
    frames,
    cancelFrame,
    addListener,
    removeListener,
    setPlaybackIntent(intended: boolean) {
      playbackIntended = intended
    },
    setHidden(hidden: boolean) {
      visibility.hidden = hidden
      visibility.dispatchEvent(new Event("visibilitychange"))
    },
    element: () => element,
    update(next: Partial<Props>) {
      Object.assign(props, next)
      render()
    },
    select(src: Props["src"], next: HTMLAudioElement | null = {} as HTMLAudioElement) {
      element = next
      props.src = src
      render()
    },
    captureCleanup() {
      const disposals = effects.map(({ dispose }) => dispose)
      return () => disposals.forEach((dispose) => dispose?.())
    },
    replayEffects() {
      unmount?.()
      effects.forEach((entry) => {
        entry.dispose = entry.setup()
      })
    },
    dispose() {
      unmount?.()
    },
  }
}

describe("waveform animation lifecycle", () => {
  function dequeue(frames: Map<number, FrameRequestCallback>) {
    const next = frames.entries().next().value
    if (!next) throw new Error("Expected a queued waveform frame")
    const [id, callback] = next
    frames.delete(id)
    return callback
  }

  it("settles back to exactly idle scales when paused and stops scheduling frames", () => {
    const waveform = mountWaveform({ isPlaying: true })
    waveform.handle.ensureStarted()
    const scales: number[][] = []
    waveform.handle.subscribe((values) => scales.push(Array.from(values)))
    dequeue(waveform.frames)(16)
    expect(scales.at(-1)?.every((value) => value < 1)).toBe(true)

    waveform.update({ isPlaying: false })
    dequeue(waveform.frames)(32)
    expect(scales.at(-1)?.every((value) => value < 1)).toBe(true)
    for (let frame = 3; frame <= 120 && waveform.frames.size; frame++) {
      dequeue(waveform.frames)(frame * 16)
    }
    expect(scales.at(-1)).toEqual([1, 1])
    expect(waveform.frames.size).toBe(0)
    expect(waveform.contexts[0].analyser.getByteFrequencyData).toHaveBeenCalledOnce()
  })

  it("ignores dequeued frames after replacement of the loop and after disposal", () => {
    const waveform = mountWaveform({ isPlaying: true })
    waveform.handle.ensureStarted()
    const listener = vi.fn()
    waveform.handle.subscribe(listener)
    const obsolete = dequeue(waveform.frames)
    waveform.update({ reducedMotion: true })
    waveform.update({ reducedMotion: false })
    const replacement = [...waveform.frames.keys()]
    expect(replacement).toHaveLength(1)
    listener.mockClear()
    obsolete(16)
    expect(listener).not.toHaveBeenCalled()
    expect([...waveform.frames.keys()]).toEqual(replacement)

    const disposed = dequeue(waveform.frames)
    waveform.dispose()
    listener.mockClear()
    disposed(32)
    expect(listener).not.toHaveBeenCalled()
    expect(waveform.frames.size).toBe(0)
    expect(waveform.contexts[0].analyser.getByteFrequencyData).not.toHaveBeenCalled()
  })
})

describe("waveform graph ownership", () => {
  it("initializes lazily and reuses one connected graph on repeated commands", () => {
    const waveform = mountWaveform()
    expect(waveform.contexts).toHaveLength(0)
    waveform.handle.ensureStarted()
    waveform.handle.ensureStarted()
    expect(waveform.contexts).toHaveLength(1)
    const [context] = waveform.contexts
    expect(context.createMediaElementSource).toHaveBeenCalledExactlyOnceWith(waveform.element())
    expect(context.sources[0].connect).toHaveBeenCalledExactlyOnceWith(context.analyser)
    expect(context.analyser.connect).toHaveBeenCalledExactlyOnceWith(context.gain)
    expect(context.gain.connect).toHaveBeenCalledExactlyOnceWith(context.destination)
  })

  it("disconnects on replacement or missing source and reuses a known element's node", () => {
    const waveform = mountWaveform()
    const first = waveform.element()
    waveform.handle.ensureStarted()
    const [context] = waveform.contexts
    const [firstNode] = context.sources
    waveform.select(undefined, null)
    expect(firstNode.disconnect).toHaveBeenCalledOnce()
    waveform.select("first.mp3", first)
    expect(firstNode.connect).toHaveBeenCalledTimes(2)
    expect(context.createMediaElementSource).toHaveBeenCalledOnce()

    waveform.select("second.mp3")
    expect(firstNode.disconnect).toHaveBeenCalledTimes(2)
    expect(context.sources[1].connect).toHaveBeenCalledExactlyOnceWith(context.analyser)
    expect(waveform.contexts).toHaveLength(1)
    expect(context.close).not.toHaveBeenCalled()
  })

  it("cancels frames, releases subscribers and disconnects and closes the graph once", () => {
    const waveform = mountWaveform({ isPlaying: true })
    const listener = vi.fn()
    waveform.handle.subscribe(listener)
    waveform.handle.ensureStarted()
    const [frame, tick] = [...waveform.frames.entries()][0]
    const [context] = waveform.contexts
    waveform.dispose()
    waveform.dispose()
    tick(16)
    waveform.handle.ensureStarted()
    expect(waveform.cancelFrame).toHaveBeenCalledExactlyOnceWith(frame)
    expect(waveform.frames.size).toBe(0)
    expect(listener).toHaveBeenCalledOnce()
    expect(context.sources[0].disconnect).toHaveBeenCalledOnce()
    expect(context.analyser.disconnect).toHaveBeenCalledOnce()
    expect(context.gain.disconnect).toHaveBeenCalledOnce()
    expect(context.close).toHaveBeenCalledOnce()
    expect(waveform.contexts).toHaveLength(1)
  })

  it("can clean up before initialization or after an already closed context", () => {
    const waveform = mountWaveform()
    waveform.dispose()
    waveform.replayEffects()
    waveform.handle.ensureStarted()
    const [context] = waveform.contexts
    context.state = "closed"
    waveform.dispose()
    expect(context.close).not.toHaveBeenCalled()
    expect(context.sources[0].disconnect).toHaveBeenCalledOnce()
  })

  it("handles rejected close and late resume without reviving or disposing a replacement graph", async () => {
    const waveform = mountWaveform()
    waveform.handle.ensureStarted()
    const [old] = waveform.contexts
    const staleCleanup = waveform.captureCleanup()
    let rejectResume!: (error: Error) => void
    let rejectClose!: (error: Error) => void
    old.state = "suspended"
    old.resume.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectResume = reject
        }),
    )
    old.close.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectClose = reject
        }),
    )
    waveform.handle.ensureStarted()

    waveform.select("second.mp3")
    waveform.replayEffects()
    // Playback's owner supplies a fresh element when effects are replayed.
    waveform.select("third.mp3")
    waveform.handle.ensureStarted()
    const replacement = waveform.contexts[1]
    staleCleanup()
    rejectResume(new Error("obsolete resume"))
    rejectClose(new Error("close failed"))
    await Promise.resolve()

    expect(old.close).toHaveBeenCalledOnce()
    expect(replacement.close).not.toHaveBeenCalled()
    expect(replacement.sources[0].disconnect).not.toHaveBeenCalled()
    waveform.handle.ensureStarted()
    expect(waveform.contexts).toHaveLength(2)
    expect(replacement.createMediaElementSource).toHaveBeenCalledOnce()
  })

  it("disposes a partially initialized graph and permits a later initialization", () => {
    const waveform = mountWaveform()
    waveform.setFailGain(true)
    waveform.handle.ensureStarted()
    const [failed] = waveform.contexts
    expect(failed.analyser.disconnect).toHaveBeenCalledOnce()
    expect(failed.close).toHaveBeenCalledOnce()
    expect(failed.createMediaElementSource).not.toHaveBeenCalled()

    waveform.setFailGain(false)
    waveform.handle.ensureStarted()
    expect(waveform.contexts[1].sources).toHaveLength(1)
  })

  it("stops waveform frames under reduced motion while keeping gain-based output connected", () => {
    const waveform = mountWaveform({ isPlaying: true, reducedMotion: true, outputGain: 0.4 })
    waveform.handle.ensureStarted()
    const [context] = waveform.contexts
    expect(context.gain.gain.value).toBe(0.4)
    expect(waveform.frames.size).toBe(0)
    waveform.update({ reducedMotion: false, outputGain: 0.2 })
    expect(context.gain.gain.setTargetAtTime).toHaveBeenCalledWith(0.2, 2, 0.015)
    expect(waveform.frames.size).toBe(1)
    waveform.update({ reducedMotion: true, isPlaying: false })
    expect(waveform.frames.size).toBe(0)
    expect(context.gain.disconnect).not.toHaveBeenCalled()
    expect(context.close).not.toHaveBeenCalled()
  })
})

describe("waveform context recovery", () => {
  it.each(["suspended", "interrupted"])(
    "recovers an existing %s graph even under reduced motion",
    (state) => {
      const waveform = mountWaveform()
      waveform.handle.ensureStarted()
      const [context] = waveform.contexts
      expect(context.resume).not.toHaveBeenCalled()
      context.state = state as AudioContextState
      waveform.update({ reducedMotion: true })
      waveform.handle.ensureStarted(true)
      expect(context.resume).toHaveBeenCalledOnce()
      expect(context.createMediaElementSource).toHaveBeenCalledOnce()
      expect(waveform.contexts).toHaveLength(1)
    },
  )

  it("skips optional creation under reduced motion and leaves a closed context alone", () => {
    const waveform = mountWaveform({ reducedMotion: true })
    waveform.handle.ensureStarted(true)
    waveform.handle.resumeExisting(true)
    expect(waveform.contexts).toHaveLength(0)
    waveform.update({ reducedMotion: false })
    waveform.handle.ensureStarted()
    const [context] = waveform.contexts
    context.state = "closed"
    waveform.select("next.mp3")
    waveform.handle.ensureStarted(true)
    expect(context.resume).not.toHaveBeenCalled()
    expect(context.createMediaElementSource).toHaveBeenCalledOnce()
    expect(waveform.contexts).toHaveLength(1)
  })

  it("coalesces pending recovery, preserves gain on replacement, and permits retry after rejection", async () => {
    const waveform = mountWaveform({ outputGain: 0.4 })
    waveform.handle.ensureStarted()
    const [context] = waveform.contexts
    context.state = "suspended"
    let reject!: (reason: Error) => void
    context.resume.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail
        }),
    )
    waveform.handle.resumeExisting(true)
    waveform.handle.resumeExisting(true)
    waveform.select("next.mp3")
    expect(context.resume).toHaveBeenCalledOnce()
    expect(context.gain.gain.value).toBe(0.4)
    expect(context.sources[1].connect).toHaveBeenCalledExactlyOnceWith(context.analyser)
    reject(new Error("resume blocked"))
    await Promise.resolve()
    expect(context.resume).toHaveBeenCalledOnce()

    waveform.handle.resumeExisting(true)
    expect(context.resume).toHaveBeenCalledTimes(2)
    expect(waveform.contexts).toHaveLength(1)
  })

  it("foreground recovery neither creates a graph nor resumes paused playback", () => {
    const waveform = mountWaveform()
    waveform.setPlaybackIntent(true)
    waveform.setHidden(true)
    waveform.setHidden(false)
    expect(waveform.contexts).toHaveLength(0)

    waveform.handle.ensureStarted()
    const [context] = waveform.contexts
    context.state = "suspended"
    waveform.setHidden(true)
    waveform.setPlaybackIntent(false)
    waveform.setHidden(false)
    expect(context.resume).not.toHaveBeenCalled()
  })

  it("lets trusted activation supersede a pending foreground request without losing current ownership", async () => {
    const waveform = mountWaveform()
    waveform.handle.ensureStarted()
    const [context] = waveform.contexts
    context.state = "suspended"
    let settleBackground!: () => void
    let settleTrusted!: () => void
    context.resume
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settleBackground = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settleTrusted = resolve
          }),
      )

    waveform.setPlaybackIntent(true)
    waveform.setHidden(true)
    waveform.setHidden(false)
    waveform.setHidden(false)
    expect(context.resume).toHaveBeenCalledOnce()
    waveform.handle.resumeExisting(true)
    expect(context.resume).toHaveBeenCalledTimes(2)
    settleBackground()
    await Promise.resolve()
    waveform.handle.resumeExisting(true)
    expect(context.resume).toHaveBeenCalledTimes(2)
    settleTrusted()
    await Promise.resolve()
  })

  it("replaces the visibility listener on effect replay and removes it on disposal", () => {
    const waveform = mountWaveform()
    const oldListener = waveform.addListener.mock.calls[0][1]
    waveform.replayEffects()
    expect(waveform.addListener).toHaveBeenCalledTimes(2)
    expect(waveform.removeListener).toHaveBeenCalledExactlyOnceWith("visibilitychange", oldListener)
    waveform.handle.ensureStarted()
    const [context] = waveform.contexts
    context.state = "suspended"
    waveform.setPlaybackIntent(true)
    waveform.setHidden(true)
    waveform.setHidden(false)
    expect(context.resume).toHaveBeenCalledOnce()
    waveform.dispose()
    expect(waveform.removeListener).toHaveBeenCalledTimes(2)
    waveform.setHidden(true)
    waveform.setHidden(false)
    expect(context.resume).toHaveBeenCalledOnce()
  })
})
