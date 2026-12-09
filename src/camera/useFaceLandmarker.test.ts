import { useEffect, useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FaceLandmarkerResult } from "@mediapipe/tasks-vision"
import { MEDIAPIPE_WASM_BASE_URL } from "../config/mediapipe"
import type { useFaceLandmarker } from "./useFaceLandmarker"

const vision = vi.hoisted(() => ({
  resolveFiles: vi.fn(),
  createModel: vi.fn(),
  tessellation: [{ start: 10, end: 6 }],
}))

vi.mock("@mediapipe/tasks-vision", () => ({
  FilesetResolver: { forVisionTasks: vision.resolveFiles },
  FaceLandmarker: {
    createFromOptions: vision.createModel,
    FACE_LANDMARKS_FACE_OVAL: [],
    FACE_LANDMARKS_LEFT_EYE: [],
    FACE_LANDMARKS_LEFT_EYEBROW: [],
    FACE_LANDMARKS_RIGHT_EYE: [],
    FACE_LANDMARKS_RIGHT_EYEBROW: [],
    FACE_LANDMARKS_LIPS: [],
    FACE_LANDMARKS_TESSELATION: vision.tessellation,
  },
}))

vi.mock("react", () => ({
  useEffect: vi.fn(),
  useState: vi.fn(),
  useRef: <T>(initial: T) => ({ current: initial }),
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

class ControlledImage {
  src = ""
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
}

function fakeModel() {
  return { close: vi.fn(), detectForVideo: vi.fn() }
}

// Let queued initialization and disposal continuations settle.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
const video = { readyState: 0, videoWidth: 0 } as HTMLVideoElement
const owners: Array<() => void> = []

function mount(
  render: typeof useFaceLandmarker,
  enabled = true,
  element = video as HTMLVideoElement | null,
) {
  const writes = vi.fn()
  const onBlendshapes = vi.fn()
  let cleanup: ReturnType<Parameters<typeof useEffect>[0]>
  vi.mocked(useState).mockImplementation((initial?: unknown): [unknown, typeof writes] => [
    initial,
    writes,
  ])
  vi.mocked(useEffect).mockImplementation((effect) => {
    cleanup = effect()
  })
  render(element, enabled, onBlendshapes)

  const dispose = () => {
    cleanup?.()
    cleanup = undefined
  }
  owners.push(dispose)
  return { writes, onBlendshapes, dispose }
}

function environment() {
  const images: ControlledImage[] = []
  const drawImage = vi.fn()
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn<() => { drawImage: typeof drawImage } | null>(() => ({ drawImage })),
  }
  const createElement = vi.fn(() => canvas)
  let nextFrame = 0
  const frames = new Map<number, FrameRequestCallback>()
  const requestFrame = vi.fn((callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  const cancelFrame = vi.fn((id: number) => frames.delete(id))
  function takeFrame() {
    const next = frames.entries().next().value
    if (!next) throw new Error("No scheduled frame")
    const [id, callback] = next
    frames.delete(id)
    return callback
  }
  vi.stubGlobal(
    "Image",
    class extends ControlledImage {
      constructor() {
        super()
        images.push(this)
      }
    },
  )
  vi.stubGlobal("document", { createElement })
  vi.stubGlobal("requestAnimationFrame", requestFrame)
  vi.stubGlobal("cancelAnimationFrame", cancelFrame)
  return { images, drawImage, canvas, createElement, requestFrame, cancelFrame, frames, takeFrame }
}

beforeEach(() => {
  vi.resetModules()
  vision.resolveFiles.mockResolvedValue({})
})

afterEach(() => {
  owners.splice(0).forEach((dispose) => dispose())
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe("FaceLandmarker initialization ownership", () => {
  it("does not initialize for a disabled owner or a missing video", async () => {
    const env = environment()
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const disabled = mount(render, false)
    const missing = mount(render, true, null)
    await vi.dynamicImportSettled()

    expect(vision.resolveFiles).not.toHaveBeenCalled()
    expect(vision.createModel).not.toHaveBeenCalled()
    expect(disabled.writes).not.toHaveBeenCalled()
    expect(missing.writes).not.toHaveBeenCalled()
    expect(env.requestFrame).not.toHaveBeenCalled()
  })

  it("shares one preload, initialization, and warm-up across concurrent and later owners", async () => {
    const env = environment()
    const pending = deferred<ReturnType<typeof fakeModel>>()
    vision.createModel.mockReturnValue(pending.promise)
    const { preloadFaceLandmarker, useFaceLandmarker: render } = await import("./useFaceLandmarker")
    preloadFaceLandmarker()
    const first = mount(render)
    const second = mount(render)
    await vi.dynamicImportSettled()
    expect(vision.resolveFiles).toHaveBeenCalledExactlyOnceWith(MEDIAPIPE_WASM_BASE_URL)
    expect(vision.createModel).toHaveBeenCalledOnce()
    expect(env.images).toHaveLength(0)

    const model = fakeModel()
    pending.resolve(model)
    await settle()
    expect(env.images).toHaveLength(1)
    expect(env.requestFrame).not.toHaveBeenCalled()
    const [image] = env.images
    expect(image.src).toBeTruthy()
    image.onload?.()
    await settle()
    expect(env.createElement).toHaveBeenCalledExactlyOnceWith("canvas")
    expect(env.canvas).toMatchObject({ width: 640, height: 480 })
    expect(env.drawImage).toHaveBeenCalledExactlyOnceWith(image, 80, 0, 480, 480)
    expect(model.detectForVideo).toHaveBeenCalledExactlyOnceWith(env.canvas, expect.any(Number))
    expect(first.writes).toHaveBeenCalledWith(vision.tessellation)
    expect(second.writes).toHaveBeenCalledWith(vision.tessellation)
    expect(env.requestFrame).toHaveBeenCalledTimes(2)

    first.dispose()
    expect(env.cancelFrame).toHaveBeenCalledExactlyOnceWith(1)
    expect(model.close).not.toHaveBeenCalled()
    second.dispose()
    const later = mount(render)
    await settle()
    expect(later.writes).toHaveBeenCalledWith(vision.tessellation)
    expect(env.requestFrame).toHaveBeenCalledTimes(3)
    expect(vision.createModel).toHaveBeenCalledOnce()
    expect(env.images).toHaveLength(1)
    expect(model.detectForVideo).toHaveBeenCalledOnce()
    expect(model.close).not.toHaveBeenCalled()
  })

  it("leaves a disposed run silent while a replacement joins pending warm-up", async () => {
    const env = environment()
    const model = fakeModel()
    vision.createModel.mockResolvedValue(model)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const obsolete = mount(render)
    await vi.dynamicImportSettled()
    expect(env.images).toHaveLength(1)
    obsolete.dispose()
    obsolete.writes.mockClear()
    obsolete.onBlendshapes.mockClear()
    const replacement = mount(render)

    env.images[0].onload?.()
    await settle()
    expect(obsolete.writes).not.toHaveBeenCalled()
    expect(obsolete.onBlendshapes).not.toHaveBeenCalled()
    expect(replacement.writes).toHaveBeenCalledWith(vision.tessellation)
    expect(env.requestFrame).toHaveBeenCalledOnce()
    expect(vision.createModel).toHaveBeenCalledOnce()
    expect(model.close).not.toHaveBeenCalled()
  })

  it("publishes creation failure only to live owners and shares one successful retry", async () => {
    const env = environment()
    const pending = deferred<ReturnType<typeof fakeModel>>()
    const model = fakeModel()
    vision.createModel.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(model)
    const { preloadFaceLandmarker, useFaceLandmarker: render } = await import("./useFaceLandmarker")
    preloadFaceLandmarker()
    const live = mount(render)
    const obsolete = mount(render)
    let retry: ReturnType<typeof mount> | undefined
    // Start the retry while the old rejection is still notifying its subscribers.
    live.writes.mockImplementation((value) => {
      if (value === "error") retry = mount(render)
    })
    await vi.dynamicImportSettled()
    obsolete.dispose()
    obsolete.writes.mockClear()
    obsolete.onBlendshapes.mockClear()
    pending.reject(new Error("Model creation failed"))
    await settle()
    expect(obsolete.writes).not.toHaveBeenCalled()
    expect(obsolete.onBlendshapes).not.toHaveBeenCalled()
    expect(live.writes).toHaveBeenCalledWith("error")
    expect(env.requestFrame).not.toHaveBeenCalled()
    live.dispose()

    expect(retry).toBeDefined()
    const joined = mount(render)
    await vi.dynamicImportSettled()
    expect(vision.createModel).toHaveBeenCalledTimes(2)
    expect(env.images).toHaveLength(1)
    env.images[0].onload?.()
    await settle()
    expect(retry?.writes).toHaveBeenCalledWith(vision.tessellation)
    expect(joined.writes).toHaveBeenCalledWith(vision.tessellation)
    expect(retry?.writes).not.toHaveBeenCalledWith("error")
    expect(joined.writes).not.toHaveBeenCalledWith("error")
    expect(env.requestFrame).toHaveBeenCalledTimes(2)
    expect(model.close).not.toHaveBeenCalled()
  })

  it("reports a WASM fileset rejection before allocating a model and retries on remount", async () => {
    const env = environment()
    const model = fakeModel()
    vision.resolveFiles.mockRejectedValueOnce(new Error("WASM files unavailable"))
    vision.createModel.mockResolvedValue(model)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const first = mount(render)
    await vi.dynamicImportSettled()
    expect(first.writes).toHaveBeenCalledWith("error")
    expect(vision.createModel).not.toHaveBeenCalled()
    expect(env.images).toHaveLength(0)
    expect(env.requestFrame).not.toHaveBeenCalled()
    first.dispose()

    const retry = mount(render)
    await vi.dynamicImportSettled()
    expect(vision.resolveFiles).toHaveBeenCalledTimes(2)
    expect(vision.createModel).toHaveBeenCalledOnce()
    expect(env.images).toHaveLength(1)
    env.images[0].onload?.()
    await settle()
    expect(retry.writes).toHaveBeenCalledWith(vision.tessellation)
    expect(env.requestFrame).toHaveBeenCalledOnce()
  })

  it.each(["image error", "missing context", "warm-up inference error"])(
    "closes a created model after %s and allows a clean retry",
    async (failure) => {
      const env = environment()
      const failedModel = fakeModel()
      const replacement = fakeModel()
      if (failure === "missing context") env.canvas.getContext.mockReturnValueOnce(null)
      if (failure === "warm-up inference error") {
        failedModel.detectForVideo.mockImplementationOnce(() => {
          throw new Error("Warm-up inference failed")
        })
      }
      vision.createModel.mockResolvedValueOnce(failedModel).mockResolvedValueOnce(replacement)
      const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
      const first = mount(render)
      await vi.dynamicImportSettled()
      expect(env.images).toHaveLength(1)
      if (failure === "image error") env.images[0].onerror?.()
      else env.images[0].onload?.()
      await settle()
      expect(first.writes).toHaveBeenCalledWith("error")
      expect(failedModel.close).toHaveBeenCalledOnce()
      expect(env.requestFrame).not.toHaveBeenCalled()
      first.dispose()

      const retry = mount(render)
      await vi.dynamicImportSettled()
      expect(env.images).toHaveLength(2)
      env.images[1].onload?.()
      await settle()
      expect(vision.createModel).toHaveBeenCalledTimes(2)
      expect(retry.writes).toHaveBeenCalledWith(vision.tessellation)
      expect(retry.writes).not.toHaveBeenCalledWith("error")
      expect(failedModel.close).toHaveBeenCalledOnce()
      expect(replacement.close).not.toHaveBeenCalled()
      expect(env.requestFrame).toHaveBeenCalledOnce()
    },
  )
})

function faceResult(score?: number): FaceLandmarkerResult {
  return {
    faceLandmarks: [[{ x: 0.4, y: 0.5, z: -0.1, visibility: 1 }]],
    faceBlendshapes:
      score === undefined
        ? []
        : [
            {
              headIndex: 0,
              headName: "",
              categories: [{ categoryName: "jawOpen", displayName: "", index: 0, score }],
            },
          ],
    facialTransformationMatrixes: [],
  }
}

async function finishWarmup(env: ReturnType<typeof environment>, imageIndex = 0) {
  await vi.dynamicImportSettled()
  expect(env.images[imageIndex]).toBeDefined()
  env.images[imageIndex].onload?.()
  await settle()
}

describe("FaceLandmarker live inference ownership", () => {
  it("follows native video callbacks and cancels them when the scan owner is disposed", async () => {
    const env = environment()
    const model = fakeModel()
    model.detectForVideo.mockReturnValue(faceResult())
    vision.createModel.mockResolvedValue(model)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const requestVideoFrameCallback = vi.fn<(callback: () => void) => number>(() => 17)
    const cancelVideoFrameCallback = vi.fn()
    const frame = {
      readyState: 2,
      videoWidth: 640,
      videoHeight: 480,
      requestVideoFrameCallback,
      cancelVideoFrameCallback,
    }
    const owner = mount(render, true, frame as unknown as HTMLVideoElement)
    await finishWarmup(env)
    expect(model.detectForVideo).toHaveBeenCalledTimes(2)
    expect(env.requestFrame).not.toHaveBeenCalled()
    requestVideoFrameCallback.mock.calls[0][0]()
    expect(model.detectForVideo).toHaveBeenCalledTimes(3)

    owner.dispose()
    expect(cancelVideoFrameCallback).toHaveBeenCalledExactlyOnceWith(17)
    requestVideoFrameCallback.mock.calls[1][0]()
    expect(model.detectForVideo).toHaveBeenCalledTimes(3)
    expect(requestVideoFrameCallback).toHaveBeenCalledTimes(2)
  })

  it("processes the first frame and skips repeats without relying on display or currentTime", async () => {
    const env = environment()
    const model = fakeModel()
    model.detectForVideo.mockReturnValue(faceResult(0.3))
    vision.createModel.mockResolvedValue(model)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const quality = { totalVideoFrames: 7, droppedVideoFrames: 2 }
    const frame = {
      readyState: 2,
      videoWidth: 640,
      videoHeight: 480,
      currentTime: 0,
      getVideoPlaybackQuality: () => quality,
    }
    const owner = mount(render, true, frame as HTMLVideoElement)
    await finishWarmup(env)
    expect(model.detectForVideo).toHaveBeenCalledTimes(2)
    frame.currentTime = 1
    env.takeFrame()(10)
    quality.totalVideoFrames++
    quality.droppedVideoFrames++
    env.takeFrame()(20)
    expect(model.detectForVideo).toHaveBeenCalledTimes(3)
    expect(owner.onBlendshapes.mock.calls).toEqual([[null], [{ jawOpen: 0.3 }], [{ jawOpen: 0.3 }]])
    const staleFrame = env.takeFrame()
    owner.dispose()
    quality.totalVideoFrames++
    staleFrame(30)
    expect(model.detectForVideo).toHaveBeenCalledTimes(3)
    expect(env.frames.size).toBe(0)
  })

  it("accepts counter resets and a replacement stream without resetting model timestamps", async () => {
    const env = environment()
    const model = fakeModel()
    model.detectForVideo.mockReturnValue(faceResult())
    vision.createModel.mockResolvedValue(model)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const quality = { totalVideoFrames: 7, droppedVideoFrames: 0 }
    const frame = {
      readyState: 2,
      videoWidth: 640,
      videoHeight: 480,
      srcObject: {},
      getVideoPlaybackQuality: () => quality,
    }
    const clock = vi.spyOn(performance, "now").mockReturnValue(100)
    try {
      mount(render, true, frame as unknown as HTMLVideoElement)
      await finishWarmup(env)
      quality.totalVideoFrames = 1
      env.takeFrame()(10)
      env.takeFrame()(20)
      expect(model.detectForVideo).toHaveBeenCalledTimes(3)
      frame.srcObject = {}
      env.takeFrame()(30)
      env.takeFrame()(40)
      expect(model.detectForVideo).toHaveBeenCalledTimes(4)
      const times = model.detectForVideo.mock.calls.map(([, timestamp]) => timestamp)
      expect(times.every((time, index) => index === 0 || time > times[index - 1])).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it("keeps scanning when the playback-quality API reports no live frame count", async () => {
    const env = environment()
    const model = fakeModel()
    model.detectForVideo.mockReturnValue(faceResult())
    vision.createModel.mockResolvedValue(model)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const frame = {
      readyState: 2,
      videoWidth: 640,
      videoHeight: 480,
      getVideoPlaybackQuality: () => ({ totalVideoFrames: 0, droppedVideoFrames: 0 }),
    }
    mount(render, true, frame as HTMLVideoElement)
    await finishWarmup(env)
    env.takeFrame()(10)
    env.takeFrame()(20)
    expect(model.detectForVideo).toHaveBeenCalledTimes(4)
  })

  it("requires ready video and positive width, then processes each usable scheduled frame", async () => {
    const env = environment()
    const model = fakeModel()
    model.detectForVideo.mockReturnValue(faceResult(0.3))
    vision.createModel.mockResolvedValue(model)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const frame = { readyState: 1, videoWidth: 640, videoHeight: 480 }
    const owner = mount(render, true, frame as HTMLVideoElement)
    await finishWarmup(env)
    model.detectForVideo.mockClear()
    owner.writes.mockClear()
    owner.onBlendshapes.mockClear()

    env.takeFrame()(10)
    frame.readyState = 2
    frame.videoWidth = 0
    env.takeFrame()(20)
    expect(model.detectForVideo).not.toHaveBeenCalled()
    expect(owner.writes).not.toHaveBeenCalled()
    expect(owner.onBlendshapes).not.toHaveBeenCalled()

    frame.videoWidth = 640
    env.takeFrame()(30)
    env.takeFrame()(40)
    expect(model.detectForVideo).toHaveBeenCalledTimes(2)
    expect(model.detectForVideo).toHaveBeenLastCalledWith(frame, expect.any(Number))
    expect(owner.writes).toHaveBeenCalledWith("tracking")
    expect(owner.writes).toHaveBeenCalledWith({ width: 640, height: 480 })
    expect(env.frames.size).toBe(1)
  })

  it("publishes current geometry and expressions through missing blendshapes, face loss, and reacquisition", async () => {
    const env = environment()
    const model = fakeModel()
    const first = faceResult(0.3)
    const missing = faceResult()
    const reacquired = faceResult(0.8)
    reacquired.faceLandmarks[0][0].x = 0.6
    model.detectForVideo
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(missing)
      .mockReturnValueOnce({ ...missing, faceLandmarks: [] })
      .mockReturnValueOnce(reacquired)
    vision.createModel.mockResolvedValue(model)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const frame = { readyState: 0, videoWidth: 640, videoHeight: 480 }
    const owner = mount(render, true, frame as HTMLVideoElement)
    await finishWarmup(env)
    frame.readyState = 2
    owner.onBlendshapes.mockClear()

    env.takeFrame()(10)
    expect(owner.writes).toHaveBeenCalledWith(first.faceLandmarks[0])
    expect(owner.onBlendshapes).toHaveBeenLastCalledWith({ jawOpen: 0.3 })
    env.takeFrame()(20)
    expect(owner.writes).toHaveBeenCalledWith(missing.faceLandmarks[0])
    expect(owner.onBlendshapes).toHaveBeenLastCalledWith(null)
    owner.writes.mockClear()
    env.takeFrame()(30)
    expect(owner.writes.mock.calls).toEqual([[null], ["no-face"]])
    expect(owner.onBlendshapes).toHaveBeenLastCalledWith(null)
    env.takeFrame()(40)
    expect(owner.writes).toHaveBeenCalledWith(reacquired.faceLandmarks[0])
    expect(owner.writes).toHaveBeenLastCalledWith("tracking")
    expect(owner.onBlendshapes).toHaveBeenLastCalledWith({ jawOpen: 0.8 })
  })

  it("stops a failed loop, initializes a replacement, and ignores a disposed callback", async () => {
    const env = environment()
    const failed = fakeModel()
    const fresh = fakeModel()
    failed.detectForVideo.mockReturnValue(faceResult(0.3))
    fresh.detectForVideo.mockReturnValue(faceResult(0.8))
    vision.createModel.mockResolvedValueOnce(failed).mockResolvedValueOnce(fresh)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const frame = { readyState: 0, videoWidth: 640, videoHeight: 480 }
    const obsolete = mount(render, true, frame as HTMLVideoElement)
    await finishWarmup(env)
    frame.readyState = 2
    env.takeFrame()(10)
    expect(obsolete.onBlendshapes).toHaveBeenLastCalledWith({ jawOpen: 0.3 })
    const failedFrame = env.takeFrame()
    failed.detectForVideo.mockImplementationOnce(() => {
      throw new Error("Inference failed")
    })
    obsolete.writes.mockClear()
    failedFrame(20)
    await settle()
    expect(obsolete.writes.mock.calls).toEqual([["error"], [null]])
    expect(obsolete.onBlendshapes).toHaveBeenLastCalledWith(null)
    expect(env.frames.size).toBe(0)
    expect(failed.close).toHaveBeenCalledOnce()
    obsolete.dispose()

    frame.readyState = 0
    const replacement = mount(render, true, frame as HTMLVideoElement)
    await finishWarmup(env, 1)
    expect(vision.createModel).toHaveBeenCalledTimes(2)
    frame.readyState = 2
    env.takeFrame()(30)
    expect(replacement.onBlendshapes).toHaveBeenLastCalledWith({ jawOpen: 0.8 })
    const staleFrame = env.takeFrame()
    const frameId = env.requestFrame.mock.results.at(-1)?.value
    replacement.dispose()
    replacement.writes.mockClear()
    replacement.onBlendshapes.mockClear()
    fresh.detectForVideo.mockClear()
    staleFrame(40)
    expect(env.cancelFrame).toHaveBeenLastCalledWith(frameId)
    expect(env.frames.size).toBe(0)
    expect(fresh.detectForVideo).not.toHaveBeenCalled()
    expect(replacement.writes).not.toHaveBeenCalled()
    expect(replacement.onBlendshapes).not.toHaveBeenCalled()
    expect(fresh.close).not.toHaveBeenCalled()
  })

  it("does not run a queued peer frame on a shared model that another owner closed", async () => {
    const env = environment()
    const model = fakeModel()
    model.detectForVideo.mockReturnValueOnce(undefined).mockImplementation(() => {
      throw new Error("Inference failed")
    })
    vision.createModel.mockResolvedValue(model)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const frame = { readyState: 0, videoWidth: 640, videoHeight: 480 }
    const first = mount(render, true, frame as HTMLVideoElement)
    const peer = mount(render, true, frame as HTMLVideoElement)
    await finishWarmup(env)
    expect(env.frames.size).toBe(2)
    frame.readyState = 2
    env.takeFrame()(10)
    await settle()
    expect(first.writes).toHaveBeenCalledWith("error")
    expect(model.close).toHaveBeenCalledOnce()

    model.detectForVideo.mockClear()
    env.takeFrame()(20)
    expect(model.detectForVideo).not.toHaveBeenCalled()
    expect(peer.onBlendshapes.mock.calls).toEqual([[null], [null]])
    expect(env.frames.size).toBe(0)
    expect(peer.writes).toHaveBeenCalledWith("error")
    expect(peer.writes).toHaveBeenLastCalledWith(null)
    expect(model.close).toHaveBeenCalledOnce()
  })

  it("keeps a replacement cached when an old peer delivers its last queued frame", async () => {
    const env = environment()
    const retired = fakeModel()
    const fresh = fakeModel()
    retired.detectForVideo.mockReturnValueOnce(undefined).mockImplementation(() => {
      throw new Error("Inference failed")
    })
    fresh.detectForVideo.mockReturnValue(faceResult(0.8))
    vision.createModel.mockResolvedValueOnce(retired).mockResolvedValueOnce(fresh)
    const { useFaceLandmarker: render } = await import("./useFaceLandmarker")
    const frame = { readyState: 0, videoWidth: 640, videoHeight: 480 }
    mount(render, true, frame as HTMLVideoElement)
    const peer = mount(render, true, frame as HTMLVideoElement)
    await finishWarmup(env)
    frame.readyState = 2
    env.takeFrame()(10)
    const staleFrame = env.takeFrame()
    await settle()

    frame.readyState = 0
    const replacement = mount(render, true, frame as HTMLVideoElement)
    await finishWarmup(env, 1)
    frame.readyState = 2
    staleFrame(20)
    await settle()
    expect(peer.writes).toHaveBeenCalledWith("error")
    expect(retired.detectForVideo).toHaveBeenCalledTimes(2)
    expect(retired.close).toHaveBeenCalledOnce()
    expect(env.frames.size).toBe(1)
    env.takeFrame()(30)
    expect(replacement.onBlendshapes).toHaveBeenLastCalledWith({ jawOpen: 0.8 })
    mount(render)
    await settle()
    expect(vision.createModel).toHaveBeenCalledTimes(2)
    expect(fresh.close).not.toHaveBeenCalled()
  })
})
