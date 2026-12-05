import { useRef } from "react"
import { afterEach, expect, it, vi } from "vitest"
import type { FaceLandmarkPoint } from "./useFaceLandmarker"
import { useHeadPose } from "./useHeadPose"

vi.mock("react", () => ({ useRef: vi.fn() }))
afterEach(() => vi.resetAllMocks())

function face(noseX: number) {
  const points: FaceLandmarkPoint[] = []
  points[1] = { x: noseX, y: 0, z: 0 }
  points[33] = { x: 0, y: 0, z: 0 }
  points[263] = { x: 1, y: 0, z: 0 }
  return points
}

function mount() {
  const refs: Array<{ current: unknown }> = []
  return (points: FaceLandmarkPoint[] | null) => {
    let index = 0
    vi.mocked(useRef).mockImplementation((initial) => (refs[index++] ??= { current: initial }))
    return useHeadPose(points)
  }
}

it.each([1, -1])("applies both hysteresis bands for turn direction %s", (direction) => {
  const observe = mount()
  const hold = (turn: number) => {
    const points = face((1 + direction * turn) / 2)
    // Let the smoothed signal settle well within each boundary probe.
    for (let frame = 0; frame < 59; frame++) observe(points)
    return observe(points)
  }

  expect(hold(0.239)?.state).toBe("front")
  expect(hold(0.241)?.state).toBe("moderate")
  expect(hold(0.239)?.state).toBe("moderate")
  expect(hold(0.499)).toMatchObject({ state: "moderate", farSide: direction > 0 ? "B" : "A" })
  expect(hold(0.501)).toMatchObject({ state: "strong", fadeIntensity: 1 })
  expect(hold(0.401)?.state).toBe("strong")
  expect(hold(0.399)?.state).toBe("moderate")
  expect(hold(0.181)?.state).toBe("moderate")
  expect(hold(0.179)).toMatchObject({ state: "front", farSide: null, fadeIntensity: 0 })
})

it("holds its pose through missing or degenerate landmarks and resumes after face loss", () => {
  const observe = mount()
  expect(observe(face(0.5))).toEqual({ state: "front", yaw: 0, farSide: null, fadeIntensity: 0 })
  const turn = face(1)
  for (let frame = 0; frame < 8; frame++) observe(turn)
  const tracked = observe(turn)
  expect(tracked?.state).toBe("strong")
  expect(observe([])).toEqual(tracked)
  const degenerate = face(0)
  degenerate[263] = degenerate[33]
  expect(observe(degenerate)).toEqual(tracked)
  expect(observe(null)).toBeNull()
  expect(observe(face(0.5))?.state).toBe("strong")
})
