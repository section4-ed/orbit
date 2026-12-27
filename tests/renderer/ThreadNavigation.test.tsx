import { act, fireEvent, render, screen } from '@testing-library/react'
import { useLayoutEffect, useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ThreadItem } from '../../src/shared/thread'
import type { Visit } from '../../src/renderer/state/history'
import { historyPages } from '../../src/renderer/thread/historyPages'
import { ThreadNavigation } from '../../src/renderer/thread/ThreadNavigation'
import { useThreadHistory } from '../../src/renderer/thread/useThreadHistory'
import { useThreadScroll } from '../../src/renderer/thread/useThreadScroll'

const ROW = 40
const HEADER = 80
const VIEWPORT = 200
const at = (index: number, from = 0) => HEADER + (index - from) * ROW
const data = { shells: [] }

function transcript(length: number, prompts: number[] = [], responses: number[] = []): ThreadItem[] {
  return Array.from({ length }, (_, index) => {
    const id = `row:${index}`
    if (prompts.includes(index)) return { id, kind: 'user', text: `Prompt ${index}`, at: null }
    if (responses.includes(index)) return { id, kind: 'assistant', text: `Answer ${index}`, at: null }
    return { id, kind: 'tools', calls: [] }
  })
}

function Harness({ items, active, visit, flatTail }: { items: ThreadItem[]; active: boolean; visit?: Visit; flatTail?: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const history = useThreadHistory(items, visit, scrollRef)
  useLayoutEffect(() => {
    const scroller = scrollRef.current!
    const height = at(items.length, history.from)
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: VIEWPORT },
      scrollHeight: { configurable: true, value: height },
    })
    scroller.scrollTop = Math.min(scroller.scrollTop, height - VIEWPORT)
  }, [items.length, history.from])
  useLayoutEffect(() => {
    const scroller = scrollRef.current!
    let top = scroller.scrollTop
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (next: number) => { top = Math.max(0, Math.min(next, scroller.scrollHeight - VIEWPORT)) },
    })
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 500, VIEWPORT)
  }, [])
  const scroll = useThreadScroll(scrollRef, history, data, visit, !active, false)
  const rowRect = (index: number) => () => new DOMRect(0, at(index, history.from) - scrollRef.current!.scrollTop, 500, ROW)

  return (
    <>
      <button onClick={scroll.followEnd}>Follow live end</button>
      <div ref={scrollRef} tabIndex={0} role="region" aria-label="Session transcript" onScroll={event => scroll.noteScroll(event.currentTarget)}>
        <div ref={scroll.contentRef}>
          <ThreadNavigation active={active} scrollRef={scrollRef} items={items}
            from={history.from} reveal={history.reveal} showAll={history.showAll}
            expandHistory={scroll.expandHistory} isReaderScroll={scroll.isReaderScroll} placeNavigation={scroll.placeNavigation} />
          <ol data-transcript-list="">
            {historyPages(items, []).map(({ key, rows }) => {
              const start = Number(rows[0]!.id.split(':')[1])
              const from = Math.max(start, history.from)
              if (from >= start + rows.length) return null
              const messages = rows.slice(from - start).map((row, offset) => (
                <li key={row.id} data-thread-message={row.id} ref={el => { if (el) el.getBoundingClientRect = rowRect(from + offset) }} />
              ))
              if (flatTail && start + rows.length === items.length) return messages
              return (
                <li key={key} data-thread-page="" data-start={start} data-end={start + rows.length}
                  ref={el => { if (el) el.getBoundingClientRect = rowRect(from) }}>
                  <ol>{messages}</ol>
                </li>
              )
            })}
          </ol>
        </div>
      </div>
    </>
  )
}

const region = () => screen.getByRole('region', { name: 'Session transcript' })
const navigation = () => screen.queryByRole('group', { name: 'Thread navigation' })
const button = (name: string) => screen.getByRole('button', { name })
const scrollTo = (top: number) => {
  const root = region()
  root.scrollTop = top
  fireEvent.scroll(root)
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
afterEach(() => vi.useRealTimers())

it('opens only on reader movement, with one pending dismissal and no target lookups during scrolling', () => {
  const items = transcript(560, [400, 500], [510])
  const view = render(<Harness items={items} active />)
  const root = region()
  const lookup = vi.spyOn(root, 'querySelector')
  const measure = vi.spyOn(root, 'getBoundingClientRect')
  const readTop = vi.spyOn(root, 'scrollTop', 'get')
  expect(navigation()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  expect(root.querySelectorAll('[data-thread-message]')).toHaveLength(80)

  fireEvent.scroll(root) // The initial tail placement.
  expect(navigation()).toBeNull()
  for (let i = 0; i < 20; i++) scrollTo(200 + i * 10)
  expect(navigation()).toBeInTheDocument()
  expect(lookup).not.toHaveBeenCalled()
  expect(measure).not.toHaveBeenCalled()
  expect(root.querySelectorAll('[data-thread-message]')).toHaveLength(80)
  expect(vi.getTimerCount()).toBe(1)

  act(() => vi.runOnlyPendingTimers())
  expect(navigation()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  fireEvent.click(button('Follow live end'))
  fireEvent.scroll(root)
  expect(navigation()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)

  scrollTo(500)
  view.rerender(<Harness items={items} active={false} />)
  expect(navigation()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  readTop.mockClear()
  scrollTo(600)
  // The existing transcript listener still records the offset. Navigation reads nothing when inactive.
  expect(readTop).toHaveBeenCalledTimes(2)
  expect(lookup).not.toHaveBeenCalled()
  expect(measure).not.toHaveBeenCalled()
  view.rerender(<Harness items={items} active />)
  expect(navigation()).toBeNull()
  scrollTo(700)
  expect(navigation()).toBeInTheDocument()
  view.unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it('uses the preceding page end for a flat page after a large backfill', () => {
  const items = transcript(560, [520])
  render(<Harness items={items} active flatTail />)
  const root = region()
  scrollTo(at(525, 480))
  fireEvent.click(button('Go to beginning'))
  const id = vi.fn(() => 'row:0')
  Object.defineProperty(items[0], 'id', { get: id })
  scrollTo(at(525, 0))
  fireEvent.click(button('Previous prompt'))
  expect(root.scrollTop).toBe(at(520, 0))
  expect(id).not.toHaveBeenCalled()
})

it('steps backward from the viewport across a page boundary and saves the actual beginning on demand', () => {
  const visit: Visit = { key: 'session:run:synthetic' }
  render(<Harness items={transcript(560, [60, 400, 500, 520])} active visit={visit} />)
  const root = region()
  scrollTo(at(525, 480))

  const previous = button('Previous prompt')
  previous.focus()
  fireEvent.click(previous)
  expect(root.scrollTop).toBe(at(520, 480))
  expect(root.querySelectorAll('[data-thread-message]')).toHaveLength(80)
  fireEvent.click(previous)
  expect(root.scrollTop).toBe(at(500, 480))

  fireEvent.click(previous)
  expect(root.scrollTop).toBe(at(400, 320))
  expect(root.querySelectorAll('[data-thread-message]')).toHaveLength(240)
  expect(visit).toMatchObject({ scroll: at(400, 320), threadStart: { id: 'row:320', index: 320 } })
  expect(previous).toHaveFocus()
  expect(root.querySelector('[data-search-match]')).toBeNull()

  fireEvent.click(button('Go to beginning'))
  expect(root.scrollTop).toBe(0)
  expect(root.querySelectorAll('[data-thread-message]')).toHaveLength(560)
  expect(visit.scroll).toBe(0)
  expect(visit.threadStart).toBeUndefined()
})

it('jumps to the latest recorded response even with later rows and preserves the reading position near the live end', () => {
  const visit: Visit = { key: 'session:run:synthetic' }
  render(<Harness items={transcript(560, [500, 556], [400, 555])} active visit={visit} />)
  const root = region()
  scrollTo(at(510, 480))
  fireEvent.click(button('Go to last response'))
  const responseTop = at(555, 480)
  expect(root.scrollTop).toBe(responseTop)
  expect(root.scrollHeight - VIEWPORT).toBe(responseTop)
  fireEvent.scroll(root)
  expect(root).not.toHaveAttribute('data-follow-end')
  expect(visit.scroll).toBe(responseTop)
  expect(root.querySelectorAll('[data-thread-message]')).toHaveLength(80)

  act(() => vi.runOnlyPendingTimers())
  expect(navigation()).toBeNull()
  fireEvent.click(button('Follow live end'))
  fireEvent.scroll(root)
  expect(navigation()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})

it('reveals an older page when the latest response is outside the mounted history', () => {
  render(<Harness items={transcript(560, [500], [370, 410])} active />)
  const root = region()
  scrollTo(at(510, 480))
  const last = button('Go to last response')
  last.focus()
  fireEvent.click(last, { detail: 1 })
  expect(root.scrollTop).toBe(at(410, 330))
  expect(root.querySelectorAll('[data-thread-message]')).toHaveLength(230)
  expect(root).toHaveFocus()
})

it('supports keyboard focus after the scroll settles and reports missing destinations', () => {
  render(<Harness items={transcript(12, [6])} active />)
  scrollTo(at(3))
  const previous = button('Previous prompt')
  previous.focus()
  act(() => vi.runOnlyPendingTimers())
  expect(navigation()).toBeInTheDocument()
  expect(previous).toHaveFocus()
  fireEvent.click(previous)
  expect(screen.getByRole('status')).toHaveTextContent('No earlier prompt')
  fireEvent.click(button('Go to last response'))
  expect(screen.getByRole('status')).toHaveTextContent('No recorded response')
  fireEvent.keyDown(previous, { key: 'Escape' })
  expect(region()).toHaveFocus()
  expect(navigation()).toBeNull()
})
