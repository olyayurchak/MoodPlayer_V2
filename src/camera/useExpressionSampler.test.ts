import { useEffect, useRef } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { useExpressionSampler as renderExpressionSampler } from "./useExpressionSampler"

vi.mock("react", () => ({
  useCallback: <T>(callback: T) => callback,
  useEffect: vi.fn(),
  useRef: vi.fn(),
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

function mount() {
  const refs: Array<{ current: unknown }> = []
  let previousKey: unknown
  let clock = 0
  vi.spyOn(performance, "now").mockImplementation(() => clock)
  vi.spyOn(console, "log").mockImplementation(() => {})
  return {
    at: (ms: number) => (clock = ms),
    render(valid = true, resetKey = 0) {
      let index = 0
      vi.mocked(useRef).mockImplementation((initial) => (refs[index++] ??= { current: initial }))
      vi.mocked(useEffect).mockImplementation((effect) => {
        if (previousKey !== resetKey) effect()
        previousKey = resetKey
      })
      return renderExpressionSampler(valid, resetKey, false)
    },
  }
}

it("accepts the first valid frame and another at 180 ms, ignoring intervening frames", () => {
  const scan = mount()
  const { recordSample, getAnalysis } = scan.render()
  recordSample({ mouthSmileLeft: 0.03 })
  expect(getAnalysis().mood).toBe("happy")
  scan.at(179)
  recordSample({})
  expect(getAnalysis().mood).toBe("happy")
  scan.at(180)
  recordSample({})
  expect(getAnalysis().mood).toBe("chill")
})

it("uses the median of per-frame bilateral means with available categories", () => {
  const scan = mount()
  const { recordSample, getAnalysis } = scan.render()
  recordSample({ mouthSmileLeft: 0.015, mouthSmileRight: 0.035 })
  scan.at(180)
  recordSample({ mouthSmileRight: 0.03 })
  scan.at(360)
  recordSample({ jawOpen: 1 })
  expect(getAnalysis().evidence.mouthSmileRamp).toBeCloseTo(0.75)
})

it("ignores paused and null frames and resets samples and cadence for a new scan", () => {
  const scan = mount()
  scan.render(false).recordSample({ mouthSmileLeft: 0.03 })
  const active = scan.render()
  active.recordSample(null)
  active.recordSample({ mouthFrownLeft: 0.007 })
  expect(active.getAnalysis().mood).toBe("melancholic")
  scan.at(1)
  const retry = scan.render(true, 1)
  expect(retry.getAnalysis()).toMatchObject({ mood: "chill", scores: { happy: 0, melancholic: 0 } })
  retry.recordSample({ mouthSmileRight: 0.03 })
  expect(retry.getAnalysis().mood).toBe("happy")
})

it("reports Chill with zero expression evidence before the first sample", () => {
  const { getAnalysis } = mount().render()
  expect(getAnalysis()).toMatchObject({ mood: "chill", scores: { happy: 0, melancholic: 0 } })
})
