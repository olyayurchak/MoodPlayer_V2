import { useEffect, useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import CtaPill from "../components/CtaPill"
import { preloadVibeResultVideo } from "../components/vibeResultVideo"
import { useFadeTransition } from "../hooks/useFadeTransition"
import IntroScreen from "./IntroScreen"

const orb = vi.hoisted(() => ({ load: undefined as (() => Promise<unknown>) | undefined }))
vi.mock("../intro3/GlassOrbCanvas", () => ({ default: () => null }))
vi.mock("../components/vibeResultVideo", () => ({ preloadVibeResultVideo: vi.fn() }))

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  lazy: (load: () => Promise<unknown>) => {
    orb.load = load
    return () => null
  },
  useEffect: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
}))

function mount<T>(render: () => T) {
  const state: unknown[] = []
  const refs: Array<{ current: unknown }> = []

  return () => {
    let stateIndex = 0
    let refIndex = 0
    vi.mocked(useState).mockImplementation((initial?: unknown) => {
      const index = stateIndex++
      if (!(index in state)) state[index] = initial
      return [
        state[index],
        (next: unknown) => {
          state[index] = next
        },
      ]
    })
    vi.mocked(useRef).mockImplementation((initial) => (refs[refIndex++] ??= { current: initial }))
    return render()
  }
}

function mountIntro(onCtaClick: () => boolean) {
  const render = mount(() => IntroScreen({ onCtaClick }))
  return () => {
    const intro = render()
    const cta = intro.props.children[2].props.children.props.children[1]
    expect(cta.type).toBe(CtaPill)
    const button = CtaPill(cta.props)
    expect(button.type).toBe("button")
    // Native pointer, Enter, and Space activations converge on this click handler.
    return {
      click: button.props.onClick as () => void,
      activating: intro.props["data-intro-activating"],
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal("window", { setTimeout, clearTimeout, matchMedia: () => ({ matches: false }) })
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  )
  vi.stubGlobal("cancelAnimationFrame", vi.fn())
  vi.mocked(useEffect).mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe("Intro CTA navigation", () => {
  it("leaves activation unset when the real transition rejects the click during Intro fade-in", () => {
    const fade = mount(() => useFadeTransition("camera"))
    expect(fade().navigate("intro")).toBe(true)
    vi.advanceTimersToNextTimer()
    expect(fade().phase).toBe("enter")

    const requestCamera = vi.fn(() => fade().navigate("camera"))
    const intro = mountIntro(requestCamera)
    intro().click()
    expect(requestCamera).toHaveReturnedWith(false)
    expect(intro().activating).toBe(false)
    expect(fade().displayedValue).toBe("intro")

    vi.advanceTimersToNextTimer()
    expect(fade().phase).toBe("none")
    intro().click()
    expect(requestCamera).toHaveLastReturnedWith(true)
    expect(intro().activating).toBe(true)
    vi.runAllTimers()
    expect(fade().displayedValue).toBe("camera")
  })

  it("activates once and rejects overlapping navigation during the outgoing fade", () => {
    const fade = mount(() => useFadeTransition("intro"))
    const requestCamera = vi.fn(() => fade().navigate("camera"))
    const intro = mountIntro(requestCamera)
    const { click } = intro()
    click()
    click()
    expect(intro().activating).toBe(true)
    expect(requestCamera).toHaveBeenCalledOnce()
    expect(fade().phase).toBe("exit")
    expect(fade().navigate("other")).toBe(false)
    vi.runAllTimers()
    expect(fade().displayedValue).toBe("camera")
    expect(fade().navigate("camera")).toBe(false)
  })

  it("starts each Intro visit without a stale activation latch", () => {
    const fade = mount(() => useFadeTransition("intro"))
    const requestCamera = () => fade().navigate("camera")
    const first = mountIntro(requestCamera)
    first().click()
    expect(first().activating).toBe(true)
    vi.runAllTimers()

    expect(fade().navigate("intro")).toBe(true)
    vi.runAllTimers()
    const next = mountIntro(requestCamera)
    expect(next().activating).toBe(false)
    next().click()
    expect(next().activating).toBe(true)
  })
})

it("skips delayed permission-video preload for a disposed Intro", async () => {
  const pendingOrb = orb.load!()
  const effects: Array<Parameters<typeof useEffect>[0]> = []
  vi.mocked(useEffect).mockImplementation((effect) => {
    effects.push(effect)
  })
  const render = mountIntro(() => true)
  render()
  const preloadEffect = effects.at(-1)!
  const dispose = preloadEffect()
  dispose?.()
  await pendingOrb
  expect(preloadVibeResultVideo).not.toHaveBeenCalled()

  const disposeNext = preloadEffect()
  await pendingOrb
  expect(preloadVibeResultVideo).toHaveBeenCalledOnce()
  disposeNext?.()
})
