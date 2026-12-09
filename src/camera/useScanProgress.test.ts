import { useEffect, useRef, useState } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { useScanProgress as renderScanProgress } from "./useScanProgress"

vi.mock("react", () => ({ useEffect: vi.fn(), useRef: vi.fn(), useState: vi.fn() }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function mount() {
  const refs: Array<{ current: unknown }> = []
  const state: unknown[] = []
  const effects: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
  const queue = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    queue.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id))

  return {
    frame(now: number) {
      const callbacks = [...queue.values()]
      queue.clear()
      for (const callback of callbacks) callback(now)
    },
    render(valid = true, key = 0) {
      let refIndex = 0
      let stateIndex = 0
      let effectIndex = 0
      const pending: Array<() => void> = []
      vi.mocked(useRef).mockImplementation((initial) => (refs[refIndex++] ??= { current: initial }))
      vi.mocked(useState).mockImplementation(
        (initial?: unknown): [unknown, (value: unknown) => void] => {
          const slot = stateIndex++
          return [(state[slot] ??= initial), (value: unknown) => (state[slot] = value)]
        },
      )
      vi.mocked(useEffect).mockImplementation((effect, deps) => {
        const slot = effectIndex++
        const previous = effects[slot]
        if (previous && deps?.every((value, index) => Object.is(value, previous.deps?.[index])))
          return
        pending.push(() => {
          previous?.cleanup?.()
          effects[slot] = { deps, cleanup: effect() || undefined }
        })
      })
      const result = renderScanProgress(valid, 1000, key)
      for (const commit of pending) commit()
      return result
    },
  }
}

it("excludes paused time and completes only at the valid duration", () => {
  const scan = mount()
  scan.render()
  scan.frame(100)
  scan.frame(400)
  expect(scan.render(false)).toEqual({ progress: 0.3, completed: false })
  scan.frame(4000)
  expect(scan.render()).toEqual({ progress: 0.3, completed: false })
  scan.frame(5000)
  expect(scan.render()).toEqual({ progress: 0.3, completed: false })
  scan.frame(5699)
  expect(scan.render()).toEqual({ progress: 0.999, completed: false })
  scan.frame(5700)
  expect(scan.render()).toEqual({ progress: 1, completed: true })
})

it("clears completed progress and starts a new timing baseline after reset", () => {
  const scan = mount()
  scan.render()
  scan.frame(100)
  scan.frame(1100)
  expect(scan.render()).toEqual({ progress: 1, completed: true })
  scan.render(true, 1)
  expect(scan.render(true, 1)).toEqual({ progress: 0, completed: false })
  scan.frame(5000)
  scan.frame(5250)
  expect(scan.render(true, 1)).toEqual({ progress: 0.25, completed: false })
})
