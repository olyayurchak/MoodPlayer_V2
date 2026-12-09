import { useEffect, useRef, useState } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { useFadeTransition as renderFadeTransition } from "./useFadeTransition"

vi.mock("react", () => ({
  useCallback: <T>(callback: T) => callback,
  useEffect: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function mountTransition(reducedMotion = false) {
  vi.useFakeTimers()
  const writes = vi.fn()
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  let cleanup: ReturnType<Parameters<typeof useEffect>[0]>
  vi.mocked(useState).mockImplementation((initial?: unknown) => [initial, writes])
  vi.mocked(useRef).mockImplementation((current) => ({ current }))
  vi.mocked(useEffect).mockImplementation((effect) => {
    cleanup = effect()
  })
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: reducedMotion }),
    setTimeout,
    clearTimeout,
  })
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id))
  const { navigate } = renderFadeTransition("intro")

  return {
    navigate,
    writes,
    unmount: () => cleanup?.(),
    takeFrames() {
      const callbacks = [...frames.values()]
      frames.clear()
      return callbacks
    },
    frame(now: number) {
      const callbacks = [...frames.values()]
      frames.clear()
      for (const callback of callbacks) callback(now)
    },
  }
}

it.each(["exit", "enter"])(
  "does not publish timer or frame updates after unmount in %s",
  (phase) => {
    const fade = mountTransition()
    expect(fade.navigate("camera")).toBe(true)
    expect(fade.writes).toHaveBeenCalledWith("exit")
    fade.frame(16)

    if (phase === "enter") {
      fade.frame(32)
      vi.advanceTimersToNextTimer()
      expect(fade.writes).toHaveBeenCalledWith("camera")
      expect(fade.writes).toHaveBeenCalledWith("enter")
      fade.frame(166)
    }

    fade.unmount()
    fade.writes.mockClear()
    vi.runAllTimers()
    expect(fade.writes).not.toHaveBeenCalled()
    fade.frame(400)
    fade.frame(416)
    expect(fade.writes).not.toHaveBeenCalled()
  },
)

it("ignores a frame already dequeued before unmount without scheduling its successor", () => {
  const fade = mountTransition()
  expect(fade.navigate("camera")).toBe(true)
  const [dequeued] = fade.takeFrames()
  fade.unmount()
  fade.writes.mockClear()
  dequeued(16)
  expect(fade.takeFrames()).toHaveLength(0)
  expect(fade.writes).not.toHaveBeenCalled()
})

it.each([
  [false, 150, 170],
  [true, 80, 80],
])("completes both fade phases exactly once (reduced motion: %s)", (reduced, outMs, inMs) => {
  const fade = mountTransition(reduced)
  expect(fade.navigate("camera")).toBe(true)
  fade.frame(16)
  fade.frame(32)
  vi.advanceTimersByTime(outMs - 1)
  expect(fade.writes.mock.calls).toEqual([["exit"], [false], [true]])
  vi.advanceTimersByTime(1)
  fade.frame(outMs + 16)
  fade.frame(outMs + 32)
  vi.advanceTimersByTime(inMs - 1)
  expect(fade.writes.mock.calls).toEqual([
    ["exit"],
    [false],
    [true],
    ["camera"],
    ["enter"],
    [false],
    [true],
  ])
  vi.advanceTimersByTime(1)
  expect(fade.writes.mock.calls.slice(-2)).toEqual([["none"], [false]])
  expect(fade.writes.mock.calls.filter(([value]) => value === "camera")).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(0)
})
