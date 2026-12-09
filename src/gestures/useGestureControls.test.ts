import { useEffect, useRef, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MEDIAPIPE_WASM_BASE_URL } from "../config/mediapipe"
import { useGestureControls as renderGestureControls } from "./useGestureControls"

const vision = vi.hoisted(() => ({ create: vi.fn(), fileset: vi.fn() }))
vi.mock("@mediapipe/tasks-vision", () => ({
  FilesetResolver: { forVisionTasks: vision.fileset },
  GestureRecognizer: { createFromOptions: vision.create },
}))
vi.mock("react", () => ({
  useState: vi.fn(),
  useRef: vi.fn(),
  useEffect: vi.fn(),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

function fakeStream() {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() })
  return { track, getTracks: () => [track], getVideoTracks: () => [track] }
}

function fakeVideo(play = Promise.resolve()) {
  return { play: vi.fn(() => play), srcObject: null, readyState: 0, videoWidth: 0 }
}

function fakeRecognizer() {
  return { close: vi.fn(), recognizeForVideo: vi.fn(() => ({ gestures: [], landmarks: [] })) }
}

let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function setup() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const getUserMedia = vi.fn()
  const createElement = vi.fn()
  const onAction = vi.fn()
  const writes = vi.fn()
  const refs: Array<{ current: unknown }> = []
  const document = { createElement, hidden: false }
  let stopCamera: (() => void) | undefined
  let closeRecognizer: (() => void) | undefined
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } })
  vi.stubGlobal("document", document)
  vision.fileset.mockResolvedValue({})
  vi.mocked(useState).mockImplementation((initial?: unknown): [unknown, typeof writes] => [
    initial,
    writes,
  ])

  function setEnabled(enabled: boolean) {
    stopCamera?.()
    let refIndex = 0
    vi.mocked(useRef).mockImplementation((initial) => (refs[refIndex++] ??= { current: initial }))
    vi.mocked(useEffect).mockImplementationOnce((effect) => {
      stopCamera = effect() || undefined
    })
    vi.mocked(useEffect).mockImplementationOnce((effect) => {
      if (!closeRecognizer) closeRecognizer = effect() || undefined
    })
    renderGestureControls({ enabled, onAction })
  }

  dispose = () => {
    stopCamera?.()
    closeRecognizer?.()
    stopCamera = undefined
    closeRecognizer = undefined
  }
  return { getUserMedia, createElement, document, onAction, writes, setEnabled, unmount: dispose }
}

describe("Gesture camera and recognizer ownership", () => {
  it("stops the camera on disable and reuses the recognizer until unmount", async () => {
    const hook = setup()
    const first = fakeStream()
    const second = fakeStream()
    const video = fakeVideo()
    const recognizer = fakeRecognizer()
    hook.getUserMedia.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    hook.createElement.mockReturnValueOnce(video).mockReturnValueOnce(fakeVideo())
    vision.create.mockResolvedValue(recognizer)

    hook.setEnabled(true)
    await vi.dynamicImportSettled()
    expect(vision.fileset).toHaveBeenCalledExactlyOnceWith(MEDIAPIPE_WASM_BASE_URL)
    expect(hook.writes).toHaveBeenLastCalledWith("active")
    hook.setEnabled(false)
    expect(first.track.stop).toHaveBeenCalledOnce()
    expect(video.srcObject).toBeNull()
    expect(hook.writes).toHaveBeenLastCalledWith("off")
    expect(vi.getTimerCount()).toBe(0)
    expect(recognizer.close).not.toHaveBeenCalled()
    hook.setEnabled(true)
    await settle()
    expect(hook.writes).toHaveBeenLastCalledWith("active")
    expect(vision.create).toHaveBeenCalledOnce()
    hook.unmount()
    await settle()
    expect(second.track.stop).toHaveBeenCalledOnce()
    expect(recognizer.close).toHaveBeenCalledOnce()
  })

  it.each(["disable", "unmount"])("releases a camera grant that arrives after %s", async (end) => {
    const hook = setup()
    const pending = deferred<ReturnType<typeof fakeStream>>()
    const stream = fakeStream()
    hook.getUserMedia.mockReturnValue(pending.promise)
    hook.setEnabled(true)
    if (end === "disable") hook.setEnabled(false)
    else hook.unmount()
    hook.writes.mockClear()

    pending.resolve(stream)
    await settle()
    expect(stream.track.stop).toHaveBeenCalledOnce()
    expect(hook.createElement).not.toHaveBeenCalled()
    expect(vision.create).not.toHaveBeenCalled()
    expect(hook.writes).not.toHaveBeenCalled()
    expect(hook.onAction).not.toHaveBeenCalled()
  })

  it("closes a pending recognizer on late completion after unmount", async () => {
    const hook = setup()
    const stream = fakeStream()
    const video = fakeVideo()
    const pending = deferred<ReturnType<typeof fakeRecognizer>>()
    const recognizer = fakeRecognizer()
    hook.getUserMedia.mockResolvedValue(stream)
    hook.createElement.mockReturnValue(video)
    vision.create.mockReturnValue(pending.promise)
    hook.setEnabled(true)
    await vi.dynamicImportSettled()
    expect(vision.create).toHaveBeenCalledOnce()
    hook.unmount()
    hook.writes.mockClear()

    pending.resolve(recognizer)
    await settle()
    expect(recognizer.close).toHaveBeenCalledOnce()
    expect(recognizer.recognizeForVideo).not.toHaveBeenCalled()
    expect(stream.track.stop).toHaveBeenCalledOnce()
    expect(video.srcObject).toBeNull()
    expect(hook.writes).not.toHaveBeenCalled()
    expect(hook.onAction).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps the active recognizer cached when an obsolete video play rejects", async () => {
    const hook = setup()
    const obsoletePlay = deferred<void>()
    const obsoleteStream = fakeStream()
    const activeStream = fakeStream()
    const laterStream = fakeStream()
    const active = fakeRecognizer()
    hook.getUserMedia
      .mockResolvedValueOnce(obsoleteStream)
      .mockResolvedValueOnce(activeStream)
      .mockResolvedValueOnce(laterStream)
    const obsoleteVideo = fakeVideo(obsoletePlay.promise)
    hook.createElement
      .mockReturnValueOnce(obsoleteVideo)
      .mockReturnValueOnce(fakeVideo())
      .mockReturnValueOnce(fakeVideo())
    vision.create.mockResolvedValueOnce(active).mockResolvedValueOnce(fakeRecognizer())

    hook.setEnabled(true)
    await settle()
    expect(obsoleteVideo.play).toHaveBeenCalledOnce()
    hook.setEnabled(false)
    expect(obsoleteStream.track.stop).toHaveBeenCalledOnce()
    hook.setEnabled(true)
    await vi.dynamicImportSettled()
    expect(hook.writes).toHaveBeenLastCalledWith("active")
    expect(vision.create).toHaveBeenCalledOnce()

    hook.writes.mockClear()
    obsoletePlay.reject(new DOMException("Obsolete play interrupted", "AbortError"))
    await settle()
    expect(hook.writes).not.toHaveBeenCalled()
    expect(activeStream.track.stop).not.toHaveBeenCalled()
    hook.setEnabled(false)
    hook.setEnabled(true)
    await settle()
    expect(hook.writes).toHaveBeenLastCalledWith("active")
    expect(vision.create).toHaveBeenCalledOnce()
    hook.unmount()
    await settle()
    expect(active.close).toHaveBeenCalledOnce()
  })

  it.each(["disable", "unmount"])(
    "does not create a recognizer when playback resolves after %s",
    async (end) => {
      const hook = setup()
      const stream = fakeStream()
      const playback = deferred<void>()
      const video = fakeVideo(playback.promise)
      hook.getUserMedia.mockResolvedValue(stream)
      hook.createElement.mockReturnValue(video)
      hook.setEnabled(true)
      await settle()
      expect(video.play).toHaveBeenCalledOnce()
      if (end === "disable") hook.setEnabled(false)
      else hook.unmount()
      hook.writes.mockClear()

      playback.resolve()
      await vi.dynamicImportSettled()
      await settle()
      expect(vision.fileset).not.toHaveBeenCalled()
      expect(vision.create).not.toHaveBeenCalled()
      expect(stream.track.stop).toHaveBeenCalledOnce()
      expect(video.srcObject).toBeNull()
      expect(hook.writes).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it("falls back from GPU to CPU and closes the successful recognizer once", async () => {
    const hook = setup()
    const recognizer = fakeRecognizer()
    hook.getUserMedia.mockResolvedValue(fakeStream())
    hook.createElement.mockReturnValue(fakeVideo())
    vision.create
      .mockRejectedValueOnce(new Error("GPU unavailable"))
      .mockResolvedValueOnce(recognizer)

    hook.setEnabled(true)
    await vi.dynamicImportSettled()
    expect(vision.create).toHaveBeenCalledTimes(2)
    expect(vision.create).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({ baseOptions: expect.objectContaining({ delegate: "GPU" }) }),
    )
    expect(vision.create).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ baseOptions: expect.objectContaining({ delegate: "CPU" }) }),
    )
    expect(hook.writes).toHaveBeenLastCalledWith("active")
    hook.unmount()
    hook.unmount()
    await settle()
    expect(recognizer.close).toHaveBeenCalledOnce()
  })

  it("gates inference on visibility and video readiness, then stops on track end", async () => {
    const hook = setup()
    const stream = fakeStream()
    const video = fakeVideo()
    const recognizer = fakeRecognizer()
    hook.document.hidden = true
    video.readyState = 2
    video.videoWidth = 640
    hook.getUserMedia.mockResolvedValue(stream)
    hook.createElement.mockReturnValue(video)
    vision.create.mockResolvedValue(recognizer)
    hook.setEnabled(true)
    await vi.dynamicImportSettled()

    expect(recognizer.recognizeForVideo).not.toHaveBeenCalled()
    hook.document.hidden = false
    video.readyState = 1
    vi.advanceTimersToNextTimer()
    video.readyState = 2
    video.videoWidth = 0
    vi.advanceTimersToNextTimer()
    expect(recognizer.recognizeForVideo).not.toHaveBeenCalled()
    video.videoWidth = 640
    vi.advanceTimersToNextTimer()
    expect(recognizer.recognizeForVideo).toHaveBeenCalledExactlyOnceWith(video, expect.any(Number))
    stream.track.dispatchEvent(new Event("ended"))
    expect(hook.writes).toHaveBeenLastCalledWith("unavailable")
    expect(stream.track.stop).toHaveBeenCalledOnce()
    expect(video.srcObject).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(recognizer.close).not.toHaveBeenCalled()
  })

  it("retries after both delegates reject the cached initialization", async () => {
    const hook = setup()
    const failed = fakeStream()
    const replacement = fakeStream()
    const recognizer = fakeRecognizer()
    hook.getUserMedia.mockResolvedValueOnce(failed).mockResolvedValueOnce(replacement)
    hook.createElement.mockImplementation(() => fakeVideo())
    vision.create
      .mockRejectedValueOnce(new Error("GPU unavailable"))
      .mockRejectedValueOnce(new Error("CPU unavailable"))
      .mockResolvedValueOnce(recognizer)

    hook.setEnabled(true)
    await vi.dynamicImportSettled()
    expect(hook.writes).toHaveBeenLastCalledWith("error")
    expect(failed.track.stop).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    hook.setEnabled(false)
    hook.setEnabled(true)
    await vi.dynamicImportSettled()
    expect(vision.create).toHaveBeenCalledTimes(3)
    expect(hook.writes).toHaveBeenLastCalledWith("active")
    hook.unmount()
    await settle()
    expect(replacement.track.stop).toHaveBeenCalledOnce()
    expect(recognizer.close).toHaveBeenCalledOnce()
  })

  it("stops a failed inference run and recovers on a subsequent activation", async () => {
    const hook = setup()
    const failedStream = fakeStream()
    const newStream = fakeStream()
    const video = fakeVideo()
    video.readyState = 2
    video.videoWidth = 640
    const recognizer = fakeRecognizer()
    recognizer.recognizeForVideo.mockImplementationOnce(() => {
      throw new Error("Inference failed")
    })
    hook.getUserMedia.mockResolvedValueOnce(failedStream).mockResolvedValueOnce(newStream)
    hook.createElement.mockReturnValueOnce(video).mockReturnValueOnce(fakeVideo())
    vision.create.mockResolvedValue(recognizer)
    hook.setEnabled(true)
    await vi.dynamicImportSettled()
    expect(hook.writes).toHaveBeenLastCalledWith("error")
    expect(failedStream.track.stop).toHaveBeenCalledOnce()
    expect(video.srcObject).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(hook.onAction).not.toHaveBeenCalled()

    hook.setEnabled(false)
    hook.setEnabled(true)
    await settle()
    expect(hook.writes).toHaveBeenLastCalledWith("active")
    expect(vision.create).toHaveBeenCalledOnce()
    hook.unmount()
    await settle()
    expect(newStream.track.stop).toHaveBeenCalledOnce()
    expect(recognizer.close).toHaveBeenCalledOnce()
  })

  it("ignores a callback already dequeued when its activation is disposed", async () => {
    const hook = setup()
    const schedule = vi.spyOn(globalThis, "setTimeout")
    const recognizer = fakeRecognizer()
    const video = fakeVideo()
    hook.getUserMedia.mockResolvedValue(fakeStream())
    hook.createElement.mockReturnValue(video)
    vision.create.mockResolvedValue(recognizer)
    hook.setEnabled(true)
    await vi.dynamicImportSettled()
    const queued = schedule.mock.lastCall?.[0]
    expect(queued).toBeTypeOf("function")
    hook.unmount()
    hook.writes.mockClear()
    video.readyState = 2
    video.videoWidth = 640

    if (typeof queued === "function") queued()
    expect(recognizer.recognizeForVideo).not.toHaveBeenCalled()
    expect(hook.writes).not.toHaveBeenCalled()
    expect(hook.onAction).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    await settle()
    expect(recognizer.close).toHaveBeenCalledOnce()
  })
})
