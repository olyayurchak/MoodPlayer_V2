import { useCallback, useEffect, useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useWaveformAnalyser } from "./useWaveformAnalyser"

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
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
    constructor() { contexts.push(this) }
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
    close = vi.fn(async () => { this.state = "closed" })
  }
  vi.stubGlobal("window", { AudioContext: TestContext })
  return { contexts, setFailGain: (fail: boolean) => { failGain = fail } }
}

type Props = Parameters<typeof useWaveformAnalyser>[0]
type Setup = Parameters<typeof useEffect>[0]
type Deps = readonly unknown[] | undefined

function dependenciesChanged(previous: Deps, next: Deps) {
  return !previous || !next || previous.length !== next.length ||
    next.some((value, index) => !Object.is(value, previous[index]))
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
  const props: Props = {
    getAudioElement: () => element, src: "first.mp3", isPlaying: false, barCount: 2, reducedMotion: false,
    ...options,
  }

  function render() {
    let refIndex = 0
    let callbackIndex = 0
    let effectIndex = 0
    const commit: Array<() => void> = []
    vi.mocked(useRef).mockImplementation((initial) => refs[refIndex++] ??= { current: initial })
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
    ...webAudio, handle, frames, cancelFrame,
    element: () => element,
    update(next: Partial<Props>) { Object.assign(props, next); render() },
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
      effects.forEach((entry) => { entry.dispose = entry.setup() })
    },
    dispose() { unmount?.() },
  }
}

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
    old.resume.mockImplementationOnce(() => new Promise((_, reject) => { rejectResume = reject }))
    old.close.mockImplementationOnce(() => new Promise((_, reject) => { rejectClose = reject }))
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
