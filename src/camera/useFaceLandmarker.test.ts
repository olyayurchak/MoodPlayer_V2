import { useEffect, useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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

// Let the queued initialization continuations settle. Frame callbacks are never
// invoked in this suite, and the video cannot supply an inference frame.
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
  const requestFrame = vi.fn(() => ++nextFrame)
  const cancelFrame = vi.fn()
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
  return { images, drawImage, canvas, createElement, requestFrame, cancelFrame }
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
    expect(vision.resolveFiles).toHaveBeenCalledOnce()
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
