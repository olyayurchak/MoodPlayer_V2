import { useRef } from "react"
import { afterEach, expect, it, vi } from "vitest"
import type { FaceLandmarkPoint } from "./useFaceLandmarker"
import { useHeadPose } from "./useHeadPose"

vi.mock("react", () => ({ useRef: vi.fn() }))
afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

const FRAME_MS = 1000 / 60

function face(noseX: number) {
  const points: FaceLandmarkPoint[] = []
  points[1] = { x: noseX, y: 0, z: 0 }
  points[33] = { x: 0, y: 0, z: 0 }
  points[263] = { x: 1, y: 0, z: 0 }
  return points
}

function mount() {
  const refs: Array<{ current: unknown }> = []
  const clock = vi.spyOn(performance, "now")
  let time = 0
  return (points: FaceLandmarkPoint[] | null, elapsed = FRAME_MS) => {
    time += elapsed
    clock.mockReturnValue(time)
    let index = 0
    vi.mocked(useRef).mockImplementation((initial) => (refs[index++] ??= { current: initial }))
    return useHeadPose(points)
  }
}

it.each([1, -1])("applies both hysteresis bands for turn direction %s", (direction) => {
  const observe = mount()
  const hold = (turn: number) => {
    const noseX = (1 + direction * turn) / 2
    // Let the smoothed signal settle well within each boundary probe.
    for (let frame = 0; frame < 59; frame++) observe(face(noseX))
    return observe(face(noseX))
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
  for (let frame = 0; frame < 8; frame++) observe(face(1))
  const tracked = observe(face(1))
  expect(tracked?.state).toBe("strong")
  expect(observe([])).toEqual(tracked)
  const degenerate = face(0)
  degenerate[263] = degenerate[33]
  expect(observe(degenerate)).toEqual(tracked)
  expect(observe(null)).toBeNull()
  expect(observe(face(0.5))?.state).toBe("strong")
})

it.each([1, 2, 4])("matches the original decay over equal time at a %sx frame interval", (step) => {
  const observe = mount()
  observe(face(0.5))
  let pose
  for (let frame = 0; frame < 4; frame += step) pose = observe(face(1), FRAME_MS * step)
  expect(pose?.yaw).toBeCloseTo(1 - 0.8 ** 4)
})

it("ignores re-renders of a sample and bounds the influence of a frame after a stall", () => {
  const observe = mount()
  const front = face(0.5)
  observe(front)
  expect(observe(front, 1000)?.yaw).toBe(0)
  expect(observe(face(1), 1000)?.yaw).toBeCloseTo(1 - Math.exp(-1))
})

it("does not count face loss or invalid landmarks toward the next observation", () => {
  const observe = mount()
  expect(observe(face(1))?.yaw).toBeCloseTo(0.2)
  expect(observe(null, 1000)).toBeNull()
  expect(observe(face(1), 1000)?.yaw).toBeCloseTo(0.36)
  observe([], 1000)
  expect(observe(face(1), 1000)?.yaw).toBeCloseTo(0.488)
})

it("does not enter the strong-turn state for a single outlier at 15 fps", () => {
  const observe = mount()
  observe(face(0.5))
  expect(observe(face(1), 4 * FRAME_MS)?.state).toBe("moderate")
  expect(observe(face(0.5), 4 * FRAME_MS)?.state).toBe("moderate")
  expect(observe(face(0.5), 4 * FRAME_MS)?.state).toBe("front")
})
