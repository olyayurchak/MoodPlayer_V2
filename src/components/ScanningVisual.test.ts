import { useEffect, useImperativeHandle, useRef, useState, type RefObject } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useFaceLandmarker } from "../camera/useFaceLandmarker"
import ScanningVisual from "./ScanningVisual"

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  forwardRef: (render: (props: unknown, ref: null) => unknown) => (props: unknown) =>
    render(props, null),
  useEffect: vi.fn(),
  useImperativeHandle: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
}))

vi.mock("../camera/useFaceLandmarker", () => ({
  useFaceLandmarker: vi.fn(() => ({ status: "loading", landmarks: null })),
}))
vi.mock("../camera/useHeadPose", () => ({ useHeadPose: () => null }))

function fakeVideo() {
  return { srcObject: null as MediaStream | null, play: vi.fn(async () => {}) }
}

function fakeStream() {
  const stop = vi.fn()
  return { stream: { getTracks: () => [{ stop }] } as unknown as MediaStream, stop }
}

const mountedCleanups = new Set<() => void>()

afterEach(() => {
  for (const cleanup of mountedCleanups) cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function mountCapture(width = 640, height = 480) {
  const video = Object.assign(fakeVideo(), { videoWidth: width, videoHeight: height })
  const context = { translate: vi.fn(), scale: vi.fn(), drawImage: vi.fn() }
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn((): typeof context | null => context),
    toDataURL: vi.fn(() => "data:image/jpeg;base64,c3ludGhldGlj"),
  }
  const createElement = vi.fn(() => canvas)
  vi.stubGlobal("document", { createElement })
  renderPreview(null, video, { current: null })
  const handle = vi.mocked(useImperativeHandle).mock.lastCall?.[1]()
  if (!handle || typeof handle !== "object" || !("captureFrame" in handle))
    throw new Error("ScanningVisual did not expose a capture handle")
  if (typeof handle.captureFrame !== "function") throw new Error("Capture handle is not callable")
  return { captureFrame: handle.captureFrame, canvas, context, createElement, video }
}

describe("scan frame capture", () => {
  it("mirrors the detection frame at its native size before exporting JPEG", () => {
    const { captureFrame, canvas, context, createElement, video } = mountCapture()
    expect(captureFrame()).toBe("data:image/jpeg;base64,c3ludGhldGlj")
    expect(createElement).toHaveBeenCalledExactlyOnceWith("canvas")
    expect(canvas).toMatchObject({ width: 640, height: 480 })
    expect(context.translate).toHaveBeenCalledExactlyOnceWith(640, 0)
    expect(context.scale).toHaveBeenCalledExactlyOnceWith(-1, 1)
    expect(context.translate).toHaveBeenCalledBefore(context.scale)
    expect(context.scale).toHaveBeenCalledBefore(context.drawImage)
    expect(context.drawImage).toHaveBeenCalledExactlyOnceWith(video, 0, 0, 640, 480)
    expect(context.drawImage).toHaveBeenCalledBefore(canvas.toDataURL)
    expect(canvas.toDataURL).toHaveBeenCalledExactlyOnceWith("image/jpeg", 0.85)
  })

  it.each([
    [0, 480],
    [640, 0],
  ])("skips capture at %s × %s", (width, height) => {
    const { captureFrame, createElement } = mountCapture(width, height)
    expect(captureFrame()).toBeNull()
    expect(createElement).not.toHaveBeenCalled()
  })

  it("falls back when no 2D context is available", () => {
    const { captureFrame, canvas } = mountCapture()
    canvas.getContext.mockReturnValue(null)
    expect(captureFrame()).toBeNull()
    expect(canvas.toDataURL).not.toHaveBeenCalled()
  })

  it("falls back when JPEG export throws", () => {
    const { captureFrame, canvas } = mountCapture()
    canvas.toDataURL.mockImplementation(() => {
      throw new DOMException("Canvas export blocked", "SecurityError")
    })
    expect(captureFrame()).toBeNull()
  })

  it("falls back when the detection frame cannot be drawn", () => {
    const { captureFrame, canvas, context } = mountCapture()
    context.drawImage.mockImplementation(() => {
      throw new DOMException("Video frame unavailable", "InvalidStateError")
    })
    expect(captureFrame()).toBeNull()
    expect(canvas.toDataURL).not.toHaveBeenCalled()
  })
})

function renderPreview(
  stream: MediaStream | null,
  mobile: ReturnType<typeof fakeVideo> | null,
  desktop: RefObject<ReturnType<typeof fakeVideo> | null>,
) {
  const effects: Array<Parameters<typeof useEffect>[0]> = []
  // Supply the callback-ref state and attached desktop ref, as React would
  // before running the component's effects. The canvas refs remain empty.
  vi.mocked(useState).mockReturnValue([mobile, vi.fn()])
  vi.mocked(useRef).mockReturnValue({ current: null }).mockReturnValueOnce(desktop)
  vi.mocked(useEffect).mockImplementation((effect) => {
    effects.push(effect)
  })
  ScanningVisual({ stream })

  return () => {
    const cleanups = effects.map((effect) => effect())
    const cleanup = () => {
      mountedCleanups.delete(cleanup)
      for (const dispose of cleanups) dispose?.()
    }
    mountedCleanups.add(cleanup)
    return cleanup
  }
}

describe("scan preview stream attachment", () => {
  it("attaches both previews, using mobile as the inference source, and detaches the captured elements on cleanup", () => {
    const { stream, stop } = fakeStream()
    const mobile = fakeVideo()
    const desktop = fakeVideo()
    const desktopRef = { current: desktop as typeof desktop | null }
    const cleanup = renderPreview(stream, mobile, desktopRef)()

    expect(mobile.srcObject).toBe(stream)
    expect(desktop.srcObject).toBe(stream)
    expect(mobile.play).toHaveBeenCalledOnce()
    expect(desktop.play).toHaveBeenCalledOnce()
    expect(useFaceLandmarker).toHaveBeenCalledWith(mobile, true, undefined)

    desktopRef.current = null
    cleanup()
    expect(mobile.srcObject).toBeNull()
    expect(desktop.srcObject).toBeNull()
    expect(stop).not.toHaveBeenCalled()
  })

  it("detaches an old stream before binding its replacement and clears attachments for a null stream", () => {
    const first = fakeStream().stream
    const next = fakeStream().stream
    const mobile = fakeVideo()
    const desktop = fakeVideo()
    const desktopRef = { current: desktop }
    const detachFirst = renderPreview(first, mobile, desktopRef)()
    detachFirst()
    expect(mobile.srcObject).toBeNull()
    expect(desktop.srcObject).toBeNull()

    const cleanup = renderPreview(next, mobile, desktopRef)()
    expect(mobile.srcObject).toBe(next)
    expect(desktop.srcObject).toBe(next)
    renderPreview(null, mobile, desktopRef)()
    expect(mobile.srcObject).toBeNull()
    expect(desktop.srcObject).toBeNull()
    cleanup()
    expect(mobile.play).toHaveBeenCalledTimes(2)
    expect(desktop.play).toHaveBeenCalledTimes(2)
  })

  it("leaves newer attachments in place when obsolete cleanup runs", () => {
    const mobile = fakeVideo()
    const desktop = fakeVideo()
    const desktopRef = { current: desktop }
    const oldCleanup = renderPreview(fakeStream().stream, mobile, desktopRef)()
    const next = fakeStream().stream
    renderPreview(next, mobile, desktopRef)()
    oldCleanup()

    expect(mobile.srcObject).toBe(next)
    expect(desktop.srcObject).toBe(next)
  })

  it("supports cleanup and setup replay with the same stream and missing refs", () => {
    const { stream, stop } = fakeStream()
    const desktop = fakeVideo()
    const setup = renderPreview(stream, null, { current: desktop })
    const firstCleanup = setup()
    firstCleanup()
    expect(desktop.srcObject).toBeNull()

    const secondCleanup = setup()
    firstCleanup()
    expect(desktop.srcObject).toBe(stream)
    expect(desktop.play).toHaveBeenCalledTimes(2)
    secondCleanup()
    expect(desktop.srcObject).toBeNull()
    expect(stop).not.toHaveBeenCalled()
    expect(() => renderPreview(stream, null, { current: null })()()).not.toThrow()
  })

  it("keeps a detached preview clear when pending play attempts settle", async () => {
    const mobile = fakeVideo()
    const desktop = fakeVideo()
    let resolve!: () => void
    let reject!: (error: DOMException) => void
    const started = new Promise<void>((succeed) => {
      resolve = succeed
    })
    const interrupted = new Promise<void>((_, fail) => {
      reject = fail
    })
    mobile.play.mockReturnValueOnce(started)
    desktop.play.mockReturnValueOnce(interrupted)
    const { stream, stop } = fakeStream()
    const cleanup = renderPreview(stream, mobile, { current: desktop })()
    cleanup()

    resolve()
    reject(new DOMException("Preview detached", "AbortError"))
    await started
    await interrupted.catch(() => {})

    expect(mobile.srcObject).toBeNull()
    expect(desktop.srcObject).toBeNull()
    expect(stop).not.toHaveBeenCalled()
  })
})
