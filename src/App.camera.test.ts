import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import App from "./App"
import type { CameraStreamStatus } from "./camera/useCameraStream"
import CameraPermissionCta from "./components/CameraPermissionCta"
import ScanningCta from "./components/ScanningCta"
import ScanningVisual from "./components/ScanningVisual"
import { copy } from "./content/copy"
import { useFadeTransition } from "./hooks/useFadeTransition"
import CameraPermissionScreen from "./screens/CameraPermissionScreen"
import PlayerScreen from "./screens/PlayerScreen"
import VibeResultScreen from "./screens/VibeResultScreen"

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: vi.fn(),
  useEffect: vi.fn(),
  useLayoutEffect: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
}))
vi.mock("./hooks/useFadeTransition", () => ({ useFadeTransition: vi.fn() }))
vi.mock("./screens/IntroScreen", () => ({ default: () => null }))
vi.mock("./screens/VibeResultScreen", () => ({ default: () => null }))
vi.mock("./screens/PlayerScreen", () => ({ default: () => null }))
vi.mock("./components/CameraPermissionVisual", () => ({ default: () => null }))
vi.mock("./components/ScanningVisual", () => ({ default: () => null }))
vi.mock("./camera/useFaceLandmarker", () => ({ preloadFaceLandmarker: vi.fn() }))

type Effect = Parameters<typeof useEffect>[0]
type Dependencies = Parameters<typeof useEffect>[1]
type ScreenProps = {
  cameraStatus?: CameraStreamStatus
  stream?: MediaStream | null
  requestAccess?: () => void
  suggestedMood?: string
}
type AppTree = ReactElement<{
  children: ReactElement<{
    children: ReactElement<ScreenProps>
    ref: { current: unknown }
  }>
}>

function dependenciesChanged(previous: Dependencies, next: Dependencies) {
  return (
    !previous ||
    !next ||
    previous.length !== next.length ||
    next.some((value, index) => !Object.is(value, previous[index]))
  )
}

let unmountApp: (() => void) | undefined

afterEach(() => {
  unmountApp?.()
  unmountApp = undefined
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function findProps<P>(tree: ReactNode, type: ReactElement<P>["type"]): P | undefined {
  if (!isValidElement<{ children?: ReactNode }>(tree)) return undefined
  if (tree.type === type) return tree.props as P
  for (const child of Children.toArray(tree.props.children)) {
    const props = findProps<P>(child, type)
    if (props) return props
  }
}

function mountApp(renderScanScreen = false) {
  const state: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const callbacks: Array<{ callback: Function; deps: Dependencies }> = []
  const effects: Array<{ deps: Dependencies; cleanup?: ReturnType<Effect> }> = []
  const pendingEffects: Array<() => void> = []
  const pendingLayoutEffects: Array<() => void> = []
  const frameCallbacks = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  let stateIndex = 0
  let refIndex = 0
  let callbackIndex = 0
  let effectIndex = 0
  let dirty = true
  let screen = "camera-permission"
  let phase: ReturnType<typeof useFadeTransition>["phase"] = "none"
  let screenProps: ScreenProps = {}
  let scanTree: ReactNode
  const focusHeading = vi.fn()
  const focusHiddenHeading = vi.fn()

  // Only the renderer and fade boundary are mocked. App and the camera hook
  // run their real effects, in order, after a batch of state updates.
  vi.mocked(useState).mockImplementation((initial?: unknown) => {
    const index = stateIndex++
    if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial
    return [
      state[index],
      (update: unknown) => {
        const next = typeof update === "function" ? update(state[index]) : update
        if (!Object.is(state[index], next)) {
          state[index] = next
          dirty = true
        }
      },
    ]
  })
  vi.mocked(useRef).mockImplementation((initial) => (refs[refIndex++] ??= { current: initial }))
  vi.mocked(useCallback).mockImplementation((callback, deps) => {
    const index = callbackIndex++
    const previous = callbacks[index]
    if (!previous || dependenciesChanged(previous.deps, deps)) callbacks[index] = { callback, deps }
    return callbacks[index].callback
  })
  function scheduleEffect(effect: Effect, deps: Dependencies, queue: Array<() => void>) {
    const index = effectIndex++
    const previous = effects[index]
    if (!previous || dependenciesChanged(previous.deps, deps)) {
      queue.push(() => {
        previous?.cleanup?.()
        effects[index] = { deps, cleanup: effect() }
      })
    }
  }
  vi.mocked(useEffect).mockImplementation((effect, deps) =>
    scheduleEffect(effect, deps, pendingEffects),
  )
  vi.mocked(useLayoutEffect).mockImplementation((effect, deps) =>
    scheduleEffect(effect, deps, pendingLayoutEffects),
  )
  const navigate = vi.fn(() => true)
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
  vi.stubGlobal("window", { location: { search: "" }, setTimeout, clearTimeout })
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } })
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frameCallbacks.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frameCallbacks.delete(id))
  unmountApp = () => effects.forEach(({ cleanup }) => cleanup?.())

  function flush() {
    let renders = 0
    while (dirty) {
      if (++renders > 10) throw new Error("App did not settle after state updates")
      dirty = false
      stateIndex = refIndex = callbackIndex = effectIndex = 0
      vi.mocked(useFadeTransition).mockReturnValue({
        displayedValue: screen,
        phase,
        fadeClassName: "",
        navigate,
      })
      const tree = App() as AppTree
      tree.props.children.props.ref.current = {
        querySelectorAll: () => [
          { getClientRects: () => [], focus: focusHiddenHeading },
          { getClientRects: () => [{}], focus: () => focusHeading(screen) },
        ],
      }
      screenProps = tree.props.children.props.children.props
      if (renderScanScreen && screen === "camera-permission") {
        vi.mocked(useFadeTransition).mockReturnValue({
          displayedValue: screenProps.cameraStatus === "granted" ? "scanning" : "permission",
          phase: "none",
          fadeClassName: "",
          navigate: navigateScan,
        })
        scanTree = CameraPermissionScreen(
          screenProps as ComponentProps<typeof CameraPermissionScreen>,
        )
      }
      for (const effect of pendingLayoutEffects.splice(0)) effect()
      for (const effect of pendingEffects.splice(0)) effect()
    }
  }
  const navigateScan = vi.fn()
  flush()

  return {
    getUserMedia,
    navigate,
    focusHeading,
    focusHiddenHeading,
    flush,
    get camera() {
      return screenProps
    },
    get completeScan() {
      return (screenProps as ComponentProps<typeof CameraPermissionScreen>).onScanComplete!
    },
    get result() {
      return screenProps as ComponentProps<typeof VibeResultScreen>
    },
    get player() {
      return screenProps as ComponentProps<typeof PlayerScreen>
    },
    get visual() {
      return findProps<ComponentProps<typeof ScanningVisual>>(scanTree, ScanningVisual)
    },
    get scanCta() {
      return findProps<ComponentProps<typeof ScanningCta>>(scanTree, ScanningCta)
    },
    get recoveryCta() {
      return findProps<ComponentProps<typeof CameraPermissionCta>>(scanTree, CameraPermissionCta)
    },
    get heading() {
      return findProps<{ children: string }>(scanTree, "h1")?.children
    },
    get announcement() {
      return findProps<{ role?: string; children: string }>(
        Children.toArray(findProps<{ children: ReactNode }>(scanTree, "main")?.children)[0],
        "div",
      )
    },
    tick(now: number, render = true) {
      const callbacks = [...frameCallbacks.values()]
      frameCallbacks.clear()
      for (const callback of callbacks) callback(now)
      if (render) flush()
    },
    allowCamera() {
      screenProps.requestAccess!()
      flush()
    },
    display(
      next: "intro" | "camera-permission" | "vibe-result" | "player",
      nextPhase = "none" as typeof phase,
    ) {
      screen = next
      phase = nextPhase
      dirty = true
      flush()
    },
    beginExit() {
      phase = "exit"
      dirty = true
      flush()
    },
    async grant(index: number) {
      const tracks = Array.from({ length: 2 }, () => {
        const track = Object.assign(new EventTarget(), { readyState: "live" })
        return Object.assign(track, {
          stop: vi.fn(() => {
            track.readyState = "ended"
          }),
        })
      })
      const stream = {
        getTracks: () => tracks,
        getVideoTracks: () => tracks,
      } as unknown as MediaStream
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

it("focuses the visible destination once after the accepted fade settles", () => {
  const app = mountApp()
  expect(app.focusHeading).not.toHaveBeenCalled()
  app.navigate.mockReturnValueOnce(false)
  ;(app.camera as ComponentProps<typeof CameraPermissionScreen>).onLogoClick?.()
  app.flush()
  expect(app.focusHeading).not.toHaveBeenCalled()

  ;(app.camera as ComponentProps<typeof CameraPermissionScreen>).onLogoClick?.()
  app.beginExit()
  app.display("intro", "enter")
  expect(app.focusHeading).not.toHaveBeenCalled()
  app.display("intro")
  app.display("intro")
  expect(app.focusHeading).toHaveBeenCalledExactlyOnceWith("intro")
  expect(app.focusHiddenHeading).not.toHaveBeenCalled()
})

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
  it("cancels the old requesting label timer and gives a retry its own full delay", async () => {
    vi.useFakeTimers()
    const app = mountApp(true)
    app.allowCamera()
    vi.advanceTimersByTime(500)
    app.flush()
    expect(app.recoveryCta?.label).not.toBe(copy.cameraPermission.requestingLabel)
    await app.deny(0)
    app.recoveryCta?.onClick?.()
    app.flush()
    vi.advanceTimersByTime(200)
    app.flush()
    expect(app.recoveryCta?.label).not.toBe(copy.cameraPermission.requestingLabel)
    vi.advanceTimersByTime(500)
    app.flush()
    expect(app.recoveryCta?.label).toBe(copy.cameraPermission.requestingLabel)
    await app.deny(1)
    expect(app.recoveryCta?.label).toBe(copy.cameraPermission.tryAgainLabel)
  })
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

async function startScan() {
  const app = mountApp(true)
  app.allowCamera()
  const initial = await app.grant(0)
  expect(app.visual?.stream).toBe(initial.stream)
  return { app, initial }
}

describe("scan result handoff", () => {
  it("hands off the analyzed mood without a frame and opens Player with the confirmed override", async () => {
    const { app } = await startScan()
    app.visual?.onValidScanChange?.(true)
    app.flush()
    app.visual?.onBlendshapesChange?.({ mouthFrownLeft: 0.007 })
    app.tick(0)
    app.tick(4500)
    expect(app.navigate).toHaveBeenCalledExactlyOnceWith("vibe-result")
    app.display("vibe-result")
    expect(app.result).toMatchObject({ suggestedMood: "melancholic", capturedFrame: null })

    app.result.onStartPlaylist?.("happy")
    expect(app.navigate).toHaveBeenLastCalledWith("player")
    app.display("player")
    expect(app.player.mood).toBe("happy")
  })

  it("keeps the scan suggestion when Player navigation is rejected", async () => {
    const app = mountApp()
    app.allowCamera()
    await app.grant(0)
    app.completeScan(null, "melancholic")
    app.display("vibe-result")
    app.navigate.mockReturnValueOnce(false)

    app.result.onStartPlaylist?.("happy")
    app.flush()

    expect(app.navigate).toHaveBeenLastCalledWith("player")
    expect(app.result.suggestedMood).toBe("melancholic")
  })

  it("ignores a duplicate confirmation after accepting the manual override", async () => {
    const app = mountApp()
    app.allowCamera()
    await app.grant(0)
    app.completeScan(null, "melancholic")
    app.display("vibe-result")
    app.navigate.mockReturnValueOnce(true).mockReturnValueOnce(false)
    const confirm = app.result.onStartPlaylist!

    confirm("happy")
    app.beginExit()
    confirm("chill")
    app.display("player")

    expect(app.player.mood).toBe("happy")
  })

  it("keeps the accepted scan result when a duplicate completion is rejected during the fade", async () => {
    const app = mountApp()
    app.allowCamera()
    await app.grant(0)
    // Model the real transition boundary: the first navigation starts the
    // exit fade and subsequent navigation requests are rejected until it ends.
    app.navigate.mockReturnValueOnce(true).mockReturnValue(false)
    const complete = app.completeScan
    const acceptedFrame = "data:image/jpeg;base64,Zmlyc3Q="
    complete(acceptedFrame, "happy")
    app.beginExit()
    complete(null, "chill")
    app.display("vibe-result")

    expect(app.result).toMatchObject({ capturedFrame: acceptedFrame, suggestedMood: "happy" })
  })

  it("keeps the outgoing portrait through rescan fade and accepts only the new stream result", async () => {
    const app = mountApp()
    app.allowCamera()
    await app.grant(0)
    const obsoleteComplete = app.completeScan
    const firstFrame = "data:image/jpeg;base64,Zmlyc3Q="
    obsoleteComplete(firstFrame, "happy")
    app.display("vibe-result")
    app.result.onScanAgain?.()
    expect(app.navigate).toHaveBeenLastCalledWith("camera-permission")
    app.beginExit()
    expect(app.result).toMatchObject({ capturedFrame: firstFrame, suggestedMood: "happy" })

    app.display("camera-permission")
    await app.grant(1)
    app.navigate.mockClear()
    obsoleteComplete(firstFrame, "happy")
    expect(app.navigate).not.toHaveBeenCalled()
    app.completeScan(null, "melancholic")
    expect(app.navigate).toHaveBeenCalledExactlyOnceWith("vibe-result")
    app.display("vibe-result")
    expect(app.result).toMatchObject({ capturedFrame: null, suggestedMood: "melancholic" })
  })
})

describe("terminal face processing failure", () => {
  it("stops the camera on initialization failure and waits for a fresh grant after Try Again", async () => {
    const { app, initial } = await startScan()
    const failed = app.visual!
    failed.onFaceStatusChange?.("loading")
    failed.onFaceStatusChange?.("error")
    failed.onFaceStatusChange?.("error")
    app.flush()

    for (const track of initial.tracks) expect(track.stop).toHaveBeenCalledOnce()
    expect(app.camera.stream).toBeNull()
    expect(app.camera.cameraStatus).toBe("granted")
    expect(app.visual).toBeUndefined()
    expect(app.heading).toBe(copy.cameraPermission.errorMediaPipeHeading)
    expect(app.announcement).toMatchObject({
      role: "status",
      children: expect.stringContaining(copy.cameraPermission.errorMediaPipeHeading),
    })
    expect(app.getUserMedia).toHaveBeenCalledOnce()
    expect(app.navigate).not.toHaveBeenCalled()

    app.recoveryCta?.onClick?.()
    app.recoveryCta?.onClick?.()
    app.flush()
    expect(app.getUserMedia).toHaveBeenCalledTimes(2)
    expect(app.visual).toBeUndefined()
    expect(app.recoveryCta?.disabled).toBe(true)
    expect(app.announcement?.children).toBe(copy.cameraPermission.requestingLabel)
    expect(app.heading).toBe(copy.cameraPermission.errorMediaPipeHeading)

    const replacement = await app.grant(1)
    expect(app.visual?.stream).toBe(replacement.stream)
    expect(app.announcement?.children).toBe("")
    expect(app.scanCta?.progress).toBe(0)
  })

  it("discards failed inference progress and samples even when completion is already queued", async () => {
    const { app, initial } = await startScan()
    app.visual?.onFaceStatusChange?.("tracking")
    app.visual?.onValidScanChange?.(true)
    app.flush()
    const failed = app.visual!
    const smile = { mouthSmileLeft: 1, mouthSmileRight: 1 }
    failed.onBlendshapesChange?.(smile)
    app.tick(0)
    app.tick(3000)
    expect(app.scanCta?.progress).toBeCloseTo(2 / 3)
    app.tick(4500, false)
    failed.onFaceStatusChange?.("error")
    app.flush()

    for (const track of initial.tracks) expect(track.stop).toHaveBeenCalledOnce()
    expect(app.navigate).not.toHaveBeenCalled()
    expect(app.getUserMedia).toHaveBeenCalledOnce()
    app.recoveryCta?.onClick?.()
    app.flush()
    await app.grant(1)
    expect(app.scanCta?.progress).toBe(0)

    app.visual?.onValidScanChange?.(true)
    app.flush()
    failed.onBlendshapesChange?.(smile)
    failed.onValidScanChange?.(false)
    failed.onFaceStatusChange?.("error")
    app.flush()
    app.tick(6000)
    app.tick(10499)
    expect(app.navigate).not.toHaveBeenCalled()
    app.tick(10500)

    expect(app.navigate).toHaveBeenCalledExactlyOnceWith("vibe-result")
    app.display("vibe-result")
    expect(app.camera.suggestedMood).toBe("chill")
  })

  it("keeps a denied retry explicit and preserves the permission recovery copy", async () => {
    const { app } = await startScan()
    app.visual?.onFaceStatusChange?.("error")
    app.flush()
    app.recoveryCta?.onClick?.()
    app.flush()
    await app.deny(1)

    expect(app.heading).toBe(copy.cameraPermission.errorDeniedHeading)
    expect(app.announcement?.children).toContain(copy.cameraPermission.errorDeniedHeading)
    expect(app.visual).toBeUndefined()
    expect(app.getUserMedia).toHaveBeenCalledTimes(2)
    app.recoveryCta?.onClick?.()
    app.flush()
    expect(app.getUserMedia).toHaveBeenCalledTimes(3)
  })

  it("pauses for missing face or invalid pose without releasing the camera", async () => {
    const { app, initial } = await startScan()
    app.visual?.onValidScanChange?.(true)
    app.flush()
    app.tick(0)
    app.tick(1000)
    app.visual?.onFaceStatusChange?.("no-face")
    app.visual?.onValidScanChange?.(false)
    app.flush()
    app.tick(10000)
    app.visual?.onFaceStatusChange?.("tracking")
    app.visual?.onValidScanChange?.(false)
    app.flush()
    app.tick(15000)

    expect(app.scanCta?.progress).toBeCloseTo(1000 / 4500)
    expect(app.visual?.stream).toBe(initial.stream)
    for (const track of initial.tracks) expect(track.stop).not.toHaveBeenCalled()
    expect(app.getUserMedia).toHaveBeenCalledOnce()
    expect(app.navigate).not.toHaveBeenCalled()
  })
})

describe("unexpected scan camera termination", () => {
  it("blocks queued completion and starts a clean scan only after an explicit replacement grant", async () => {
    const { app, initial } = await startScan()
    app.visual?.onValidScanChange?.(true)
    app.flush()
    const interrupted = app.visual!
    const smile = { mouthSmileLeft: 1, mouthSmileRight: 1 }
    interrupted.onBlendshapesChange?.(smile)
    app.tick(0)
    app.tick(3000)
    expect(app.scanCta?.progress).toBeCloseTo(2 / 3)

    // Track state changes before the browser delivers its queued event.
    initial.tracks[0].readyState = "ended"
    app.tick(4500)
    expect(app.navigate).not.toHaveBeenCalled()
    initial.tracks[0].dispatchEvent(new Event("ended"))
    app.flush()

    expect(app.camera.stream).toBeNull()
    expect(app.camera.cameraStatus).toBe("unavailable")
    expect(app.heading).toBe(copy.cameraPermission.errorUnavailableHeading)
    expect(app.visual).toBeUndefined()
    for (const track of initial.tracks) expect(track.stop).toHaveBeenCalledOnce()
    expect(app.getUserMedia).toHaveBeenCalledOnce()

    app.recoveryCta?.onClick?.()
    app.recoveryCta?.onClick?.()
    app.flush()
    expect(app.getUserMedia).toHaveBeenCalledTimes(2)
    expect(app.visual).toBeUndefined()
    const replacement = await app.grant(1)
    expect(app.visual?.stream).toBe(replacement.stream)
    expect(app.scanCta?.progress).toBe(0)

    app.visual?.onValidScanChange?.(true)
    app.flush()
    interrupted.onBlendshapesChange?.(smile)
    interrupted.onValidScanChange?.(false)
    interrupted.onFaceStatusChange?.("error")
    app.flush()
    app.tick(6000)
    app.tick(10499)
    expect(app.navigate).not.toHaveBeenCalled()
    app.tick(10500)

    expect(app.navigate).toHaveBeenCalledExactlyOnceWith("vibe-result")
    app.display("vibe-result")
    expect(app.camera.suggestedMood).toBe("chill")
  })

  it("keeps a denied track-loss retry explicit", async () => {
    const { app, initial } = await startScan()
    initial.tracks[1].readyState = "ended"
    initial.tracks[1].dispatchEvent(new Event("ended"))
    app.flush()
    app.recoveryCta?.onClick?.()
    app.flush()
    await app.deny(1)

    expect(app.heading).toBe(copy.cameraPermission.errorDeniedHeading)
    expect(app.visual).toBeUndefined()
    expect(app.getUserMedia).toHaveBeenCalledTimes(2)
    app.recoveryCta?.onClick?.()
    app.flush()
    expect(app.getUserMedia).toHaveBeenCalledTimes(3)
  })
})
