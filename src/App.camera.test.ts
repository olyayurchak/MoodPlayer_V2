import { useCallback, useEffect, useRef, useState, type ReactElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import App from "./App"
import type { CameraStreamStatus } from "./camera/useCameraStream"
import { useFadeTransition } from "./hooks/useFadeTransition"

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useCallback: vi.fn(),
  useEffect: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
}))
vi.mock("./hooks/useFadeTransition", () => ({ useFadeTransition: vi.fn() }))
vi.mock("./screens/IntroScreen", () => ({ default: () => null }))
vi.mock("./screens/CameraPermissionScreen", () => ({ default: () => null }))
vi.mock("./screens/VibeResultScreen", () => ({ default: () => null }))
vi.mock("./screens/PlayerScreen", () => ({ default: () => null }))

type Effect = Parameters<typeof useEffect>[0]
type Dependencies = Parameters<typeof useEffect>[1]
type ScreenProps = {
  cameraStatus?: CameraStreamStatus
  stream?: MediaStream | null
  requestAccess?: () => void
}
type AppTree = ReactElement<{ children: ReactElement<{ children: ReactElement<ScreenProps> }> }>

function dependenciesChanged(previous: Dependencies, next: Dependencies) {
  return !previous || !next || previous.length !== next.length ||
    next.some((value, index) => !Object.is(value, previous[index]))
}

let unmountApp: (() => void) | undefined

afterEach(() => {
  unmountApp?.()
  unmountApp = undefined
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

function mountApp() {
  const state: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const callbacks: Array<{ callback: Function; deps: Dependencies }> = []
  const effects: Array<{ deps: Dependencies; cleanup?: ReturnType<Effect> }> = []
  const pendingEffects: Array<() => void> = []
  let stateIndex = 0
  let refIndex = 0
  let callbackIndex = 0
  let effectIndex = 0
  let dirty = true
  let screen = "camera-permission"
  let phase: ReturnType<typeof useFadeTransition>["phase"] = "none"
  let screenProps: ScreenProps = {}

  // Only the renderer and fade boundary are mocked. App and the camera hook
  // run their real effects, in order, after a batch of state updates.
  vi.mocked(useState).mockImplementation((initial?: unknown) => {
    const index = stateIndex++
    if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial
    return [state[index], (update: unknown) => {
      const next = typeof update === "function" ? update(state[index]) : update
      if (!Object.is(state[index], next)) {
        state[index] = next
        dirty = true
      }
    }]
  })
  vi.mocked(useRef).mockImplementation((initial) => refs[refIndex++] ??= { current: initial })
  vi.mocked(useCallback).mockImplementation((callback, deps) => {
    const index = callbackIndex++
    const previous = callbacks[index]
    if (!previous || dependenciesChanged(previous.deps, deps)) callbacks[index] = { callback, deps }
    return callbacks[index].callback
  })
  vi.mocked(useEffect).mockImplementation((effect, deps) => {
    const index = effectIndex++
    const previous = effects[index]
    if (!previous || dependenciesChanged(previous.deps, deps)) {
      pendingEffects.push(() => {
        previous?.cleanup?.()
        effects[index] = { deps, cleanup: effect() }
      })
    }
  })
  const navigate = vi.fn()
  const requests: Array<{
    resolve: (stream: MediaStream) => void
    reject: (error: DOMException) => void
    promise: Promise<MediaStream>
  }> = []
  const getUserMedia = vi.fn(() => {
    let resolve!: (stream: MediaStream) => void
    let reject!: (error: DOMException) => void
    const promise = new Promise<MediaStream>((succeed, fail) => {
      resolve = succeed
      reject = fail
    })
    requests.push({ resolve, reject, promise })
    return promise
  })
  vi.stubGlobal("window", { location: { search: "" } })
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } })
  unmountApp = () => effects.forEach(({ cleanup }) => cleanup?.())

  function flush() {
    let renders = 0
    while (dirty) {
      if (++renders > 10) throw new Error("App did not settle after state updates")
      dirty = false
      stateIndex = refIndex = callbackIndex = effectIndex = 0
      vi.mocked(useFadeTransition).mockReturnValue({ displayedValue: screen, phase, fadeClassName: "", navigate })
      const tree = App() as AppTree
      screenProps = tree.props.children.props.children.props
      for (const effect of pendingEffects.splice(0)) effect()
    }
  }
  flush()

  return {
    getUserMedia,
    get camera() { return screenProps },
    allowCamera() {
      screenProps.requestAccess!()
      flush()
    },
    display(next: "intro" | "camera-permission") {
      screen = next
      phase = "none"
      dirty = true
      flush()
    },
    beginExit() {
      phase = "exit"
      dirty = true
      flush()
    },
    async grant(index: number) {
      const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }]
      const stream = { getTracks: () => tracks } as unknown as MediaStream
      requests[index].resolve(stream)
      await requests[index].promise
      flush()
      return { stream, tracks }
    },
    async deny(index: number) {
      requests[index].reject(new DOMException("Mock permission denial", "NotAllowedError"))
      await requests[index].promise.catch(() => {})
      flush()
    },
  }
}

async function reenterWhileRescanIsPending() {
  const app = mountApp()
  expect(app.getUserMedia).not.toHaveBeenCalled()
  app.allowCamera()
  const original = await app.grant(0)
  expect(app.camera.stream).toBe(original.stream)
  app.display("intro")
  app.display("camera-permission")
  expect(app.getUserMedia).toHaveBeenCalledTimes(2)
  app.display("intro")
  app.display("camera-permission")
  expect(app.camera.cameraStatus).toBe("granted")
  expect(app.camera.stream).toBeNull()
  expect(app.getUserMedia).toHaveBeenCalledTimes(2)
  return app
}

describe("App scan camera reacquisition", () => {
  it("reacquires once after stopping the obsolete grant, even after repeated re-entry", async () => {
    const app = await reenterWhileRescanIsPending()
    app.display("intro")
    app.display("camera-permission")
    expect(app.getUserMedia).toHaveBeenCalledTimes(2)

    const obsolete = await app.grant(1)
    for (const track of obsolete.tracks) expect(track.stop).toHaveBeenCalledOnce()
    expect(app.getUserMedia).toHaveBeenCalledTimes(3)
    expect(app.camera.stream).toBeNull()
    const current = await app.grant(2)
    expect(app.camera.stream).toBe(current.stream)
    expect(app.getUserMedia).toHaveBeenCalledTimes(3)
  })

  it("ignores an obsolete denial but does not automatically retry a current denial", async () => {
    const app = await reenterWhileRescanIsPending()
    await app.deny(1)
    expect(app.camera.cameraStatus).toBe("granted")
    expect(app.getUserMedia).toHaveBeenCalledTimes(3)

    await app.deny(2)
    expect(app.camera.cameraStatus).toBe("denied")
    expect(app.getUserMedia).toHaveBeenCalledTimes(3)
    app.allowCamera()
    expect(app.getUserMedia).toHaveBeenCalledTimes(4)
    expect(app.camera.cameraStatus).toBe("requesting")
  })

  it("does not reacquire off-screen when the user leaves again before settlement", async () => {
    const app = await reenterWhileRescanIsPending()
    app.display("intro")
    const obsolete = await app.grant(1)
    for (const track of obsolete.tracks) expect(track.stop).toHaveBeenCalledOnce()
    expect(app.getUserMedia).toHaveBeenCalledTimes(2)

    app.display("camera-permission")
    expect(app.getUserMedia).toHaveBeenCalledTimes(3)
  })

  it("does not restart an obsolete request during the outgoing scan fade", async () => {
    const app = await reenterWhileRescanIsPending()
    app.beginExit()
    const obsolete = await app.grant(1)
    for (const track of obsolete.tracks) expect(track.stop).toHaveBeenCalledOnce()
    expect(app.getUserMedia).toHaveBeenCalledTimes(2)
  })
})
