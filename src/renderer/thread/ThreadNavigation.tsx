import { Button } from '@orbit/design-system'
import { ArrowDownToLine, ArrowUpToLine, ChevronUp } from 'lucide-react'
import { memo, useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react'
import type { ThreadItem } from '../../shared/thread'
import type { useThreadHistory } from './useThreadHistory'
import type { useThreadScroll } from './useThreadScroll'
import styles from './ThreadNavigation.module.css'

const SCROLL_IDLE = 1800

interface Props extends Pick<ReturnType<typeof useThreadHistory>, 'from' | 'reveal' | 'showAll'>,
  Pick<ReturnType<typeof useThreadScroll>, 'expandHistory' | 'isReaderScroll' | 'placeNavigation'> {
  active: boolean
  scrollRef: RefObject<HTMLDivElement>
  items: readonly ThreadItem[] | undefined
}

/** The last recorded row whose start is above the viewport. Search the page wrappers before measuring their rows. */
function lastStartedMessage(list: Element, top: number): Element | undefined {
  const rows = list.children
  let low = 0
  let high = rows.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (rows[mid]!.getBoundingClientRect().top < top) low = mid + 1
    else high = mid
  }
  for (let i = low - 1; i >= 0; i--) {
    const row = rows[i]!
    const match = row.hasAttribute('data-thread-page') && row.firstElementChild
      ? lastStartedMessage(row.firstElementChild, top)
      : row.hasAttribute('data-thread-message') ? row : undefined
    if (match) return match
  }
}

function previousPrompt(scroller: HTMLElement, items: readonly ThreadItem[], from: number): number {
  const list = scroller.querySelector('[data-transcript-list]')
  // Allow for fractional pixels so a prompt aligned by the previous jump is skipped.
  const top = scroller.getBoundingClientRect().top + scroller.clientTop - 1
  const started = list && lastStartedMessage(list, top)
  let index = from - 1
  if (started) {
    const id = started.getAttribute('data-thread-message')
    // The original page stays flat to preserve selection. A backfill can insert pages before it.
    const page = started.closest('[data-thread-page]')
    let previous = page ? null : started.previousElementSibling
    while (previous && !previous.hasAttribute('data-thread-page')) previous = previous.previousElementSibling
    index = Math.max(from, Number(page?.getAttribute('data-start') ?? previous?.getAttribute('data-end') ?? from))
    while (index < items.length && items[index]!.id !== id) index++
    if (index === items.length) return -1
  }
  for (let i = index; i >= 0; i--) {
    if (items[i]!.kind === 'user') return i
  }
  return -1
}

/** Render inside the transcript measure. Only reader scrolling opens the controls. */
export const ThreadNavigation = memo(function ThreadNavigation({
  active, scrollRef, items, from, reveal, showAll, expandHistory, isReaderScroll, placeNavigation,
}: Props) {
  const [visible, setVisible] = useState(false)
  const [status, setStatus] = useState('')
  const group = useRef<HTMLDivElement>(null)
  const timer = useRef<number>()
  const ready = active && !!items?.length

  const close = useCallback(() => {
    window.clearTimeout(timer.current)
    timer.current = undefined
    setVisible(false)
    setStatus('')
  }, [])

  useEffect(() => {
    const scroller = scrollRef.current
    if (!ready || !scroller) {
      close()
      return
    }
    let lastTop = scroller.scrollTop
    const scroll = () => {
      const top = scroller.scrollTop
      if (top === lastTop) return
      lastTop = top
      if (!isReaderScroll(top)) return
      if (timer.current === undefined) setVisible(true)
      else window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => {
        timer.current = undefined
        // A keyboard reader can keep tabbing between the controls after the scroll settles.
        if (!group.current?.contains(document.activeElement)) close()
      }, SCROLL_IDLE)
    }
    scroller.addEventListener('scroll', scroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', scroll)
      window.clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [ready, scrollRef, isReaderScroll, close])

  if (!ready || !visible || !items) return null

  const navigate = (action: 'beginning' | 'previous' | 'last', event: MouseEvent<HTMLButtonElement>) => {
    const scroller = scrollRef.current
    if (!scroller) return
    // Keep keyboard focus for repeated jumps. A pointer jump returns focus to the transcript.
    if (event.detail) scroller.focus({ preventScroll: true })
    if (action === 'beginning') {
      if (from) expandHistory(showAll)
      placeNavigation()
    } else {
      const index = action === 'previous'
        ? previousPrompt(scroller, items, from)
        : items.findLastIndex(item => item.kind === 'assistant')
      if (index < 0) {
        setStatus(action === 'previous' ? 'No earlier prompt' : 'No recorded response')
        return
      }
      if (index < from) expandHistory(() => reveal(index))
      const target = scroller.querySelector<HTMLElement>(`[data-thread-message="${CSS.escape(items[index]!.id)}"]`)
      if (!target) return
      placeNavigation(target)
    }
    setStatus('')
  }

  return (
    <div className={styles.anchor}>
      <div ref={group} className={styles.controls} role="group" aria-label="Thread navigation"
        onBlur={(event) => {
          if (timer.current === undefined && !event.currentTarget.contains(event.relatedTarget)) close()
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          event.stopPropagation()
          scrollRef.current?.focus({ preventScroll: true })
          close()
        }}>
        <Button iconOnly hierarchy="ghost" size="sm" startIcon={<ArrowUpToLine />}
          aria-label="Go to beginning" title="Go to beginning" onClick={event => navigate('beginning', event)} />
        <Button iconOnly hierarchy="ghost" size="sm" startIcon={<ChevronUp />}
          aria-label="Previous prompt" title="Previous prompt" onClick={event => navigate('previous', event)} />
        <Button iconOnly hierarchy="ghost" size="sm" startIcon={<ArrowDownToLine />}
          aria-label="Go to last response" title="Go to last response" onClick={event => navigate('last', event)} />
        <span className={styles.status} role="status">{status}</span>
      </div>
    </div>
  )
})
