import { useLayoutEffect, useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import CameraPermissionVisual from "./CameraPermissionVisual"
import { preloadVibeResultVideo } from "./vibeResultVideo"

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useLayoutEffect: vi.fn(),
  useRef: vi.fn(),
}))

vi.mock("./vibeResultVideo", () => ({ preloadVibeResultVideo: vi.fn() }))

function deferredPlayback() {
  let resolve!: () => void
  let reject!: (error: DOMException) => void
  const promise = new Promise<void>((resolvePlayback, rejectPlayback) => {
    resolve = resolvePlayback
    reject = rejectPlayback
  })
  return { promise, resolve, reject }
}

let cleanup: (() => void) | undefined

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

function mountPermissionVisual(reducedMotion = false) {
  const attempts: ReturnType<typeof deferredPlayback>[] = []
  const motion = Object.assign(new EventTarget(), { matches: reducedMotion })
  const container = { prepend: vi.fn(), getClientRects: () => [] }
  const video = Object.assign(new EventTarget(), {
    ended: false,
    currentTime: 0,
    readyState: 3,
    HAVE_FUTURE_DATA: 3,
    buffered: { length: 1, start: () => 0, end: vi.fn(() => 3) },
    setAttribute: vi.fn(),
    remove: vi.fn(),
    pause: vi.fn(),
    play: vi.fn(() => {
      const attempt = deferredPlayback()
      attempts.push(attempt)
      return attempt.promise
    }),
  })

  vi.stubGlobal("window", { matchMedia: () => motion })
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  )
  // Drive the component's layout effect in Node with attached container refs.
  vi.mocked(useRef).mockReturnValue({ current: container })
  vi.mocked(useLayoutEffect).mockImplementation((effect) => {
    cleanup = effect() || undefined
  })
  vi.mocked(preloadVibeResultVideo).mockReturnValue(video as unknown as HTMLVideoElement)
  CameraPermissionVisual()

  return {
    video,
    emit: (event: string) => video.dispatchEvent(new Event(event)),
    setReducedMotion(matches: boolean) {
      motion.matches = matches
      motion.dispatchEvent(new Event("change"))
    },
    async settle(index: number, rejection?: "AbortError" | "NotAllowedError") {
      const attempt = attempts[index]
      if (rejection) attempt.reject(new DOMException("Mock playback rejection", rejection))
      else attempt.resolve()
      await attempt.promise.catch(() => {})
    },
    unmount() {
      cleanup?.()
      cleanup = undefined
    },
  }
}

describe("Camera Permission video playback", () => {
  it("makes one playback request while media events arrive during a pending attempt", async () => {
    const { video, emit, settle } = mountPermissionVisual()
    expect(video.play).toHaveBeenCalledTimes(1)
    emit("progress")
    emit("canplay")
    expect(video.play).toHaveBeenCalledTimes(1)

    await settle(0)
    emit("canplay")
    expect(video.play).toHaveBeenCalledTimes(1)
  })

  it("retries an interrupted start only on a later event with enough buffered media", async () => {
    const { video, emit, settle } = mountPermissionVisual()
    await settle(0, "AbortError")
    expect(video.play).toHaveBeenCalledTimes(1)

    video.buffered.end.mockReturnValue(2.49)
    emit("progress")
    expect(video.play).toHaveBeenCalledTimes(1)

    video.buffered.end.mockReturnValue(2.5)
    emit("canplay")
    expect(video.play).toHaveBeenCalledTimes(2)
    await settle(1)
    emit("progress")
    expect(video.play).toHaveBeenCalledTimes(2)
  })

  it("stops retrying after the second unexpected interruption", async () => {
    const { video, emit, settle } = mountPermissionVisual()
    await settle(0, "AbortError")
    emit("canplay")
    await settle(1, "AbortError")
    emit("progress")
    emit("canplay")
    expect(video.play).toHaveBeenCalledTimes(2)
  })

  it("does not retry an autoplay-policy rejection on media or preference changes", async () => {
    const { video, emit, settle, setReducedMotion } = mountPermissionVisual()
    await settle(0, "NotAllowedError")
    emit("progress")
    emit("canplay")
    setReducedMotion(true)
    setReducedMotion(false)
    expect(video.play).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, "AbortError"] as const)(
    "ignores late playback settlement after unmount (%s)",
    async (rejection) => {
      const { video, emit, settle, setReducedMotion, unmount } = mountPermissionVisual()
      setReducedMotion(true)
      setReducedMotion(false)
      unmount()
      await settle(0, rejection)
      emit("canplay")
      setReducedMotion(false)
      expect(video.play).toHaveBeenCalledTimes(1)
    },
  )

  it("honors reduced motion during a pending start and leaves completed playback stopped", async () => {
    const { video, emit, settle, setReducedMotion } = mountPermissionVisual(true)
    expect(video.play).not.toHaveBeenCalled()
    setReducedMotion(false)
    expect(video.play).toHaveBeenCalledTimes(1)

    video.pause.mockClear()
    setReducedMotion(true)
    expect(video.pause).toHaveBeenCalledOnce()
    setReducedMotion(false)
    expect(video.play).toHaveBeenCalledTimes(1)
    await settle(0, "AbortError")
    expect(video.play).toHaveBeenCalledTimes(2)
    await settle(1)

    video.ended = true
    setReducedMotion(true)
    setReducedMotion(false)
    emit("canplay")
    expect(video.play).toHaveBeenCalledTimes(2)
  })
})
