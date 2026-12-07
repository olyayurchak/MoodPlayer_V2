import {
  Children,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { afterEach, expect, it, vi } from "vitest"
import type { PlayerTrack } from "../../data/playerTrack"
import MobileUpNextSheet from "./MobileUpNextSheet"
import { QueueArtwork } from "./UpNextPanel"

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useId: () => "queue",
  useEffect: vi.fn(),
  useLayoutEffect: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
}))
vi.mock("react-dom", () => ({ createPortal: (children: ReactNode) => children }))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

function renderWithHooks<T>(render: () => T) {
  const states: unknown[] = []
  const refs: RefObject<unknown>[] = []
  let cleanup: (() => void) | void
  let dependencies: ReadonlyArray<unknown> | undefined
  return {
    render() {
      let stateIndex = 0
      let refIndex = 0
      const effects: Array<() => void> = []
      vi.mocked(useState).mockImplementation(
        (initial?: unknown): [unknown, (value: unknown) => void] => {
          const index = stateIndex++
          if (!(index in states)) states[index] = initial
          return [states[index], (value: unknown) => (states[index] = value)]
        },
      )
      vi.mocked(useRef).mockImplementation((initial) => (refs[refIndex++] ??= { current: initial }))
      vi.mocked(useEffect).mockImplementation((effect, next) => {
        if (dependencies && next?.every((value, index) => Object.is(value, dependencies?.[index])))
          return
        effects.push(() => {
          cleanup?.()
          cleanup = effect()
          dependencies = next
        })
      })
      const tree = render()
      effects.forEach((effect) => effect())
      return tree
    },
    refs,
    dispose() {
      cleanup?.()
    },
  }
}

type ElementProps = {
  children?: ReactNode
  track?: PlayerTrack
  onClick?: () => void
  onKeyDown?: (event: {
    key: string
    preventDefault: () => void
    stopPropagation: () => void
  }) => void
  "aria-controls"?: string
  "aria-expanded"?: boolean
  inert?: boolean
  src?: string
  loading?: string
}

function elements(tree: ReactNode): ReactElement<ElementProps>[] {
  return Children.toArray(tree).flatMap((node) =>
    isValidElement<ElementProps>(node) ? [node, ...elements(node.props.children)] : [],
  )
}

function mountSheet() {
  const tracks = ["one", "two", "three"].map((id) => ({
    id,
    title: id,
    artist: "Artist",
    artwork: `${id}.png`,
    durationLabel: "2:00",
  }))
  const onSelectTrack = vi.fn()
  const doc = { body: {}, activeElement: null as { closest: () => unknown } | null }
  const focus = vi.fn()
  vi.stubGlobal("document", doc)
  const mounted = renderWithHooks(() =>
    MobileUpNextSheet({ mood: "Happy", tracks, currentTrackId: "two", onSelectTrack }),
  )
  function render() {
    const tree = mounted.render()
    if (!isValidElement<ElementProps>(tree)) throw Error("Missing sheet")
    const nodes = elements(tree)
    const handle = nodes.find((el) => el.props["aria-controls"] === "mobile-up-next-list")
    if (!handle) throw Error("Missing handle")
    const rows = nodes
      .filter((el) => el.props.track)
      .map((el) => {
        const row = el.type as (props: ElementProps) => ReactNode
        return elements(row(el.props)).find((item) => item.type === "button")!.props
      })
    return { sheet: tree.props, handle: handle.props, rows }
  }
  const initial = render()
  // Ref order is sheet, handle, drag, click guard, list.
  mounted.refs[1].current = { focus }
  mounted.refs[4].current = { contains: (node: unknown) => node === doc.activeElement }
  return { ...initial, render, doc, focus, onSelectTrack }
}

it("exposes only the current row in the peek and restores all rows on each expansion", () => {
  const sheet = mountSheet()
  expect(sheet.handle["aria-expanded"]).toBe(false)
  expect(sheet.rows.map((row) => row.inert)).toEqual([true, false, true])
  sheet.rows[1].onClick?.()
  expect(sheet.onSelectTrack).toHaveBeenCalledWith("two")
  for (let cycle = 0; cycle < 2; cycle++) {
    sheet.render().handle.onClick?.()
    const expanded = sheet.render()
    expect(expanded.handle["aria-expanded"]).toBe(true)
    expect(expanded.rows.map((row) => row.inert)).toEqual([false, false, false])
    expanded.handle.onClick?.()
    expect(sheet.render().rows.map((row) => row.inert)).toEqual([true, false, true])
  }
})

it("dismisses on Escape and restores handle focus before rows become inert", () => {
  const sheet = mountSheet()
  sheet.handle.onClick?.()
  sheet.doc.activeElement = { closest: () => null }
  const event = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() }
  sheet.render().sheet.onKeyDown?.(event)
  expect(sheet.focus).toHaveBeenCalledWith({ preventScroll: true })
  expect(event.preventDefault).toHaveBeenCalledOnce()
  expect(event.stopPropagation).toHaveBeenCalledOnce()
  expect(sheet.render().handle["aria-expanded"]).toBe(false)
})

it("restores focus when closing from a row hidden by the peek", () => {
  const sheet = mountSheet()
  sheet.handle.onClick?.()
  sheet.doc.activeElement = { closest: () => null }
  sheet.render().handle.onClick?.()
  expect(sheet.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true })
  expect(sheet.render().handle["aria-expanded"]).toBe(false)
})

class Observer {
  static instances: Observer[] = []
  observe = vi.fn()
  disconnect = vi.fn()
  constructor(private callback: (entries: Array<{ intersectionRatio: number }>) => void) {
    Observer.instances.push(this)
  }
  deliver(intersectionRatio: number) {
    this.callback([{ intersectionRatio }])
  }
}

function mountArtwork() {
  let src = "one.png"
  let isCurrent = false
  const mounted = renderWithHooks(() => QueueArtwork({ src, isCurrent }))
  const getImage = () => mounted.render().props as ElementProps
  getImage()
  mounted.refs[0].current = {}
  // Re-render with a distinct source to model the effect following ref attachment.
  src = "two.png"
  return {
    ...mounted,
    getImage,
    source(next: string) {
      src = next
      return getImage()
    },
    current() {
      isCurrent = true
      return getImage()
    },
  }
}

it("requests visible artwork once and retains it across subsequent renders", () => {
  Observer.instances = []
  vi.stubGlobal("IntersectionObserver", Observer)
  const image = mountArtwork()
  expect(image.getImage().src).toBeUndefined()
  const [observer] = Observer.instances
  expect(observer.observe).toHaveBeenCalledOnce()
  observer.deliver(0.005)
  expect(image.getImage().src).toBeUndefined()
  observer.deliver(0.01)
  expect(image.getImage().src).toBe("two.png")
  expect(image.getImage().src).toBe("two.png")
  image.dispose()
  expect(observer.disconnect).toHaveBeenCalledOnce()
})

it("ignores dequeued callbacks from a replaced or disposed artwork observer", () => {
  Observer.instances = []
  vi.stubGlobal("IntersectionObserver", Observer)
  const image = mountArtwork()
  image.getImage()
  const [old] = Observer.instances
  image.source("new.png")
  const current = Observer.instances[1]
  current.deliver(1)
  expect(image.getImage().src).toBe("new.png")
  old.deliver(1)
  expect(image.getImage().src).toBe("new.png")
  expect(old.disconnect).toHaveBeenCalledOnce()
  image.source("later.png")
  const pending = Observer.instances[2]
  image.dispose()
  pending.deliver(1)
  expect(pending.disconnect).toHaveBeenCalledOnce()
  expect(image.getImage().src).toBeUndefined()
})

it("uses native lazy loading without an observer and keeps current artwork eager", () => {
  vi.stubGlobal("IntersectionObserver", undefined)
  const image = mountArtwork()
  expect(image.getImage()).toMatchObject({ src: "two.png", loading: "lazy" })
  expect(image.current()).toMatchObject({ src: "two.png", loading: undefined })
})
