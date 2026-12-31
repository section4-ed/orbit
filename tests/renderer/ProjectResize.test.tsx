import { act, fireEvent, render, screen } from '@testing-library/react'
import type { CSSProperties } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PanelControls } from '../../src/renderer/thread/PanelControls'

const STORE = 'orbit.projectDrawer.width'
const WIDTH = '--session-panel'
const OVER_DOCK = 'data-project-drawer-over-dock'
const splitter = () => screen.getByRole('separator', { name: 'Resize project drawer' })
const layout = () => screen.getByTestId('session-layout')
const width = () => layout().style.getPropertyValue(WIDTH)
const observe = vi.fn()
const disconnect = vi.fn()
let notify: () => void
let paneWidth: number
let defaultWidth: number

const toggle = { wide: { current: false }, name: 'project sessions', buttonRef: vi.fn(), collapse: vi.fn() }

function fixture(open = true) {
  return (
    <div data-panel="open" data-testid="outer-layout">
      <div data-panel={open ? 'open' : 'closed'} data-testid="session-layout" style={{ '--composer-measure': '1008px' } as CSSProperties}>
        {open ? <aside id="drawer" aria-label="Project sessions"><PanelControls drawerId="drawer" toggle={toggle} /></aside> : <button>Show project</button>}
      </div>
    </div>
  )
}

function pointer(type: string, clientX: number, pointerId = 1, button = 0) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button })
  Object.defineProperty(event, 'pointerId', { value: pointerId })
  fireEvent(splitter(), event)
}

beforeEach(() => {
  toggle.wide.current = false
  observe.mockClear()
  disconnect.mockClear()
  paneWidth = 1700
  defaultWidth = 360
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'session-layout' ? paneWidth : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => defaultWidth)
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { notify = callback }
    observe = observe
    disconnect = disconnect
  })
  HTMLElement.prototype.setPointerCapture = vi.fn()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture
})

describe('ProjectResize', () => {
  it('widens without replacing a saved width, and skips widening at the drag limit', () => {
    localStorage.setItem(STORE, '430')
    const save = vi.spyOn(localStorage, 'setItem')
    const { rerender } = render(fixture())
    const widen = () => screen.getByRole('button', { name: 'Widen project sessions' })
    fireEvent.click(widen())
    expect(width()).toBe('600px')
    expect(splitter()).toHaveAttribute('aria-valuenow', '600')
    expect(screen.getByRole('button', { name: 'Hide project sessions' })).toBeVisible()
    toggle.wide.current = false
    rerender(fixture(false))
    rerender(fixture())
    expect(width()).toBe('430px')
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(widen())
    fireEvent.keyDown(splitter(), { key: 'ArrowRight' })
    expect(width()).toBe('584px')
    expect(widen()).toBeVisible()
    fireEvent.keyDown(splitter(), { key: 'End' })
    expect(screen.getByRole('button', { name: 'Hide project sessions' })).toBeVisible()
  })

  it('keeps the responsive default until a captured drag changes the nearest layout, then saves once', () => {
    const save = vi.spyOn(localStorage, 'setItem')
    render(fixture())
    const edge = splitter()
    expect(edge).toHaveAttribute('aria-orientation', 'vertical')
    expect(edge).toHaveAttribute('aria-valuenow', '360')
    expect(edge).toHaveAttribute('aria-controls', screen.getByRole('complementary').id)
    expect(width()).toBe('')
    expect(observe.mock.calls.map(([node]) => node)).toEqual([layout(), screen.getByRole('complementary')])

    pointer('pointerdown', 500, 1, 2)
    pointer('pointermove', 420)
    expect(width()).toBe('')
    pointer('pointerdown', 500)
    act(() => notify())
    expect(width()).toBe('')
    expect(edge).toHaveFocus()
    expect(edge.setPointerCapture).toHaveBeenCalledExactlyOnceWith(1)
    pointer('pointermove', 420)
    pointer('pointermove', 410, 2)
    pointer('pointerup', 410, 2)
    expect(width()).toBe('440px')
    expect(screen.getByTestId('outer-layout').style.getPropertyValue(WIDTH)).toBe('')
    expect(save).not.toHaveBeenCalled()
    pointer('pointerup', 420)
    pointer('lostpointercapture', 420)
    expect(save).toHaveBeenCalledExactlyOnceWith(STORE, '440')
  })

  it('clamps to the pane without overwriting the saved width and protects the dock when the drawer reaches it', () => {
    localStorage.setItem(STORE, '550')
    render(fixture())
    const setWidth = vi.spyOn(layout().style, 'setProperty')
    const save = vi.spyOn(localStorage, 'setItem')
    expect(width()).toBe('550px')
    expect(layout()).toHaveAttribute(OVER_DOCK)

    paneWidth = 600
    act(() => notify())
    expect(width()).toBe('270px')
    expect(splitter()).toHaveAttribute('aria-valuemax', '270')
    act(() => notify())
    expect(setWidth).toHaveBeenCalledExactlyOnceWith(WIDTH, '270px')

    paneWidth = 420
    act(() => notify())
    expect(width()).toBe('189px')
    expect(splitter()).toHaveAttribute('aria-valuemin', '189')

    paneWidth = 2200
    act(() => notify())
    expect(width()).toBe('550px')
    expect(layout()).not.toHaveAttribute(OVER_DOCK)
    expect(save).not.toHaveBeenCalled()
  })

  it('does not shrink an oversized responsive default when dragging to widen it', () => {
    paneWidth = 550
    defaultWidth = 280
    render(fixture())
    pointer('pointerdown', 300)
    pointer('pointermove', 290)
    pointer('pointerup', 290)
    expect(width()).toBe('')
    expect(localStorage.getItem(STORE)).toBeNull()
  })

  it('handles arrow keys and endpoints and restores the current responsive default on reset', () => {
    render(fixture())
    const edge = splitter()
    fireEvent.keyDown(edge, { key: 'ArrowLeft' })
    expect(width()).toBe('376px')
    fireEvent.keyDown(edge, { key: 'ArrowRight' })
    expect(width()).toBe('360px')
    fireEvent.keyDown(edge, { key: 'Home' })
    expect(width()).toBe('260px')
    fireEvent.keyDown(edge, { key: 'End' })
    expect(width()).toBe('600px')
    expect(edge).toHaveAttribute('aria-valuetext', '600 pixels')

    defaultWidth = 390
    fireEvent.keyDown(edge, { key: 'Enter' })
    expect(width()).toBe('')
    expect(edge).toHaveAttribute('aria-valuenow', '390')
    expect(layout()).not.toHaveAttribute(OVER_DOCK)
    expect(localStorage.getItem(STORE)).toBeNull()
    fireEvent.keyDown(edge, { key: 'End' })
    fireEvent.doubleClick(edge)
    expect(width()).toBe('')
    expect(localStorage.getItem(STORE)).toBeNull()
  })

  it('discards a cancelled preview and clears the override when the drawer becomes a rail', () => {
    localStorage.setItem(STORE, '430')
    const { rerender } = render(fixture())
    const save = vi.spyOn(localStorage, 'setItem')
    pointer('pointerdown', 500)
    pointer('pointermove', 420)
    pointer('pointercancel', 420)
    expect(width()).toBe('430px')
    pointer('pointerdown', 500)
    pointer('pointermove', 400)
    expect(width()).toBe('530px')
    rerender(fixture(false))
    expect(width()).toBe('')
    expect(layout()).not.toHaveAttribute(OVER_DOCK)
    expect(disconnect).toHaveBeenCalledTimes(1)
    expect(save).not.toHaveBeenCalled()
    rerender(fixture())
    expect(width()).toBe('430px')
  })
})
