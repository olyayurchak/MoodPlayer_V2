import { useEffect, useState, type SetStateAction } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useCameraStream, type CameraStreamStatus } from "./useCameraStream"

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: vi.fn(),
  useState: vi.fn(),
  useRef: <T,>(initial: T) => ({ current: initial }),
  useCallback: <T,>(callback: T) => callback,
}))

function fakeStream() {
  const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }]
  const stream = { getTracks: () => tracks } as unknown as MediaStream
  return { stream, tracks }
}

function expectStopped(tracks: ReturnType<typeof fakeStream>["tracks"]) {
  for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce()
}

function deferredStream() {
  let resolve!: (stream: MediaStream) => void
  let reject!: (error: DOMException) => void
  const promise = new Promise<MediaStream>((resolveStream, rejectStream) => {
    resolve = resolveStream
    reject = rejectStream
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

function mountCamera(apiAvailable = true) {
  const attempts: ReturnType<typeof deferredStream>[] = []
  const getUserMedia = vi.fn(() => {
    const attempt = deferredStream()
    attempts.push(attempt)
    return attempt.promise
  })
  vi.stubGlobal("navigator", apiAvailable ? { mediaDevices: { getUserMedia } } : {})

  let status: CameraStreamStatus = "idle"
  const setStatus = vi.fn((update: SetStateAction<CameraStreamStatus>) => {
    status = typeof update === "function" ? update(status) : update
  })
  const setStream = vi.fn<(stream: MediaStream | null) => void>()
  const setRequestPending = vi.fn()
  vi.mocked(useState)
    .mockReturnValueOnce([null, (value) => setStream(value as MediaStream | null)])
    .mockReturnValueOnce(["idle", (value) => setStatus(value as SetStateAction<CameraStreamStatus>)])
    .mockReturnValueOnce([false, setRequestPending])

  let setup: Parameters<typeof useEffect>[0] | undefined
  vi.mocked(useEffect).mockImplementation((effect) => {
    setup = effect
    cleanup = effect() || undefined
  })
  const hook = useCameraStream()

  function unmount() {
    cleanup?.()
    cleanup = undefined
  }

  return {
    ...hook,
    getUserMedia,
    getStatus: () => status,
    setStatus,
    setStream,
    setRequestPending,
    unmount,
    replayEffect() {
      unmount()
      cleanup = setup?.() || undefined
    },
    async grant(index: number, stream: MediaStream) {
      const attempt = attempts[index]
      attempt.resolve(stream)
      await attempt.promise
    },
    async reject(index: number, name: string) {
      const attempt = attempts[index]
      attempt.reject(new DOMException("Mock camera error", name))
      await attempt.promise.catch(() => {})
    },
  }
}

describe("scan camera request ownership", () => {
  it("publishes the expected stream on a current video-only grant", async () => {
    const camera = mountCamera()
    const { stream, tracks } = fakeStream()
    expect(camera.getUserMedia).not.toHaveBeenCalled()
    camera.requestAccess()
    expect(camera.getStatus()).toBe("requesting")
    expect(camera.getUserMedia).toHaveBeenCalledWith({ video: { facingMode: "user" }, audio: false })

    await camera.grant(0, stream)
    expect(camera.getStatus()).toBe("granted")
    expect(camera.setStream).toHaveBeenLastCalledWith(stream)
    for (const track of tracks) expect(track.stop).not.toHaveBeenCalled()
  })

  it("stops all owned tracks on release and quietly reacquires after a remembered grant", async () => {
    const camera = mountCamera()
    const first = fakeStream()
    camera.requestAccess()
    await camera.grant(0, first.stream)

    camera.release()
    camera.release()
    expectStopped(first.tracks)
    expect(camera.setStream).toHaveBeenLastCalledWith(null)
    expect(camera.getStatus()).toBe("granted")

    const next = fakeStream()
    camera.setStatus.mockClear()
    camera.requestAccess()
    expect(camera.getUserMedia).toHaveBeenCalledTimes(2)
    expect(camera.setStatus).not.toHaveBeenCalled()
    await camera.grant(1, next.stream)
    expect(camera.setStream).toHaveBeenLastCalledWith(next.stream)
  })

  it("stops an obsolete grant after release without publishing state or re-requesting", async () => {
    const camera = mountCamera()
    const obsolete = fakeStream()
    camera.requestAccess()
    camera.release()
    expect(camera.getStatus()).toBe("idle")
    expect(camera.setRequestPending.mock.calls).toEqual([[true]])
    camera.setStatus.mockClear()
    camera.setStream.mockClear()

    await camera.grant(0, obsolete.stream)
    expectStopped(obsolete.tracks)
    expect(camera.setStatus).not.toHaveBeenCalled()
    expect(camera.setStream).not.toHaveBeenCalled()
    expect(camera.getUserMedia).toHaveBeenCalledOnce()
    expect(camera.setRequestPending.mock.calls).toEqual([[true], [false]])

    camera.requestAccess()
    expect(camera.getUserMedia).toHaveBeenCalledTimes(2)
    expect(camera.getStatus()).toBe("requesting")
    const next = fakeStream()
    await camera.grant(1, next.stream)
    expect(camera.setStream).toHaveBeenLastCalledWith(next.stream)
  })

  it("ignores an obsolete denial after release and lets a later request own the guard", async () => {
    const camera = mountCamera()
    camera.requestAccess()
    camera.release()
    camera.requestAccess()
    expect(camera.getUserMedia).toHaveBeenCalledOnce()
    camera.setStatus.mockClear()
    camera.setStream.mockClear()

    await camera.reject(0, "NotAllowedError")
    expect(camera.setStatus).not.toHaveBeenCalled()
    expect(camera.setStream).not.toHaveBeenCalled()
    expect(camera.getUserMedia).toHaveBeenCalledOnce()

    camera.requestAccess()
    camera.requestAccess()
    expect(camera.getUserMedia).toHaveBeenCalledTimes(2)
    const next = fakeStream()
    await camera.grant(1, next.stream)
    expect(camera.getStatus()).toBe("granted")
    expect(camera.setStream).toHaveBeenLastCalledWith(next.stream)
  })

  it("stops all tracks on a late grant after owner cleanup", async () => {
    const camera = mountCamera()
    const obsolete = fakeStream()
    camera.requestAccess()
    camera.unmount()
    camera.setStatus.mockClear()

    await camera.grant(0, obsolete.stream)
    expectStopped(obsolete.tracks)
    expect(camera.setStatus).not.toHaveBeenCalled()
    expect(camera.setStream).not.toHaveBeenCalled()
    expect(camera.setRequestPending.mock.calls).toEqual([[true]])
  })

  it("ignores a late rejection after owner cleanup", async () => {
    const camera = mountCamera()
    camera.requestAccess()
    camera.unmount()
    camera.setStatus.mockClear()

    await camera.reject(0, "NotFoundError")
    expect(camera.setStatus).not.toHaveBeenCalled()
    expect(camera.setStream).not.toHaveBeenCalled()
    expect(camera.setRequestPending.mock.calls).toEqual([[true]])
  })

  it("stops already owned tracks on unmount", async () => {
    const camera = mountCamera()
    const active = fakeStream()
    camera.requestAccess()
    await camera.grant(0, active.stream)
    camera.setStream.mockClear()
    camera.unmount()

    expectStopped(active.tracks)
    expect(camera.setStream).not.toHaveBeenCalled()
  })

  it("deduplicates rapid requests and requests while a stream is owned", async () => {
    const camera = mountCamera()
    camera.requestAccess()
    camera.requestAccess()
    camera.requestAccess()
    expect(camera.getUserMedia).toHaveBeenCalledOnce()

    await camera.grant(0, fakeStream().stream)
    camera.requestAccess()
    expect(camera.getUserMedia).toHaveBeenCalledOnce()
  })

  it("publishes a valid denial and lets the user explicitly retry", async () => {
    const camera = mountCamera()
    camera.requestAccess()
    await camera.reject(0, "NotAllowedError")
    expect(camera.getStatus()).toBe("denied")
    expect(camera.getUserMedia).toHaveBeenCalledOnce()

    camera.requestAccess()
    expect(camera.getStatus()).toBe("requesting")
    const next = fakeStream()
    await camera.grant(1, next.stream)
    expect(camera.getStatus()).toBe("granted")
    expect(camera.setStream).toHaveBeenLastCalledWith(next.stream)
  })

  it.each([
    ["SecurityError", "denied"],
    ["NotFoundError", "unavailable"],
    ["OverconstrainedError", "unavailable"],
    ["NotReadableError", "error"],
  ])("preserves mapping for a current %s", async (name, expected) => {
    const camera = mountCamera()
    camera.requestAccess()
    await camera.reject(0, name)
    expect(camera.getStatus()).toBe(expected)
    expect(camera.setStream).not.toHaveBeenCalled()
  })

  it("reports unavailable when the browser API is missing", () => {
    const camera = mountCamera(false)
    camera.requestAccess()
    expect(camera.getStatus()).toBe("unavailable")
    expect(camera.getUserMedia).not.toHaveBeenCalled()
  })

  it("recovers after effect cleanup and setup replay without opening a second pending prompt", async () => {
    const camera = mountCamera()
    camera.replayEffect()
    expect(camera.getUserMedia).not.toHaveBeenCalled()
    camera.requestAccess()
    camera.replayEffect()
    camera.requestAccess()
    expect(camera.getUserMedia).toHaveBeenCalledOnce()
    camera.setStatus.mockClear()

    const obsolete = fakeStream()
    await camera.grant(0, obsolete.stream)
    expectStopped(obsolete.tracks)
    expect(camera.setStatus).not.toHaveBeenCalled()
    expect(camera.setStream).not.toHaveBeenCalled()

    camera.requestAccess()
    expect(camera.getUserMedia).toHaveBeenCalledTimes(2)
    const next = fakeStream()
    await camera.grant(1, next.stream)
    expect(camera.setStream).toHaveBeenLastCalledWith(next.stream)
  })
})
