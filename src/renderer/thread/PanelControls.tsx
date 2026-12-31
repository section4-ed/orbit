import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type MutableRefObject, type RefCallback } from 'react'
import { Button, useRefs } from '@orbit/design-system'
import { PanelRightClose, PanelRightOpen } from 'lucide-react'
import { useCovered } from '../state/covered'
import { useDocumentVisible } from '../state/attended'
import styles from './ProjectResize.module.css'

const STORE = 'orbit.projectDrawer.width'
const PANEL_WIDTH = '--session-panel'
const OVER_DOCK = 'data-project-drawer-over-dock'
const MIN_WIDTH = 260
const PROJECT_MAX_WIDTH = 600
const WIDE_WIDTH = 720
const MAX_SHARE = 0.45
const STEP = 16

type Size = { min: number; max: number; width: number }
type Drag = { pointerId: number; x: number; start: number; requested: number | null }
type Resize = {
  size: Size | null
  observe(): () => void
  widen(): void
  preview(width: number): void
  finish(cancel: boolean, start: number): void
  save(width: number | null): void
}

function savedWidth(): number | null {
  try {
    const width = Number(localStorage.getItem(STORE))
    if (Number.isFinite(width) && width > 0) return Math.min(PROJECT_MAX_WIDTH, Math.round(width))
  } catch {
    // The control still works when local storage is unavailable.
  }
  return null
}

export interface PanelToggle {
  name: string
  wide: MutableRefObject<boolean>
  buttonRef: RefCallback<HTMLButtonElement>
  collapse(): void
}

/** Both panels share the width with the thread. Only a project has a draggable edge and a saved width. */
export function PanelControls({ drawerId, toggle }: { drawerId?: string; toggle: PanelToggle }) {
  const { wide } = toggle
  const visible = useDocumentVisible()
  const covered = useCovered()
  const button = useRef<HTMLButtonElement | null>(null)
  const resize = useRef<Resize | null>(null)
  const drag = useRef<Drag | null>(null)
  const [canWiden, setCanWiden] = useState(false)
  const [size, setSize] = useState<Size | null>(null)

  useLayoutEffect(() => {
    const drawer = button.current?.closest('aside')
    const layout = drawer?.closest<HTMLElement>('[data-panel]')
    if (!drawer || !layout) return

    let saved = drawerId ? savedWidth() : null
    let room = 0
    let applied: number | null = null
    const measure = Number.parseFloat(getComputedStyle(layout).getPropertyValue('--composer-measure'))
    // Leave the full reading measure beside the second step. A narrow pane temporarily uses its first step.
    const hasRoom = () => room >= measure + PROJECT_MAX_WIDTH
    const preferred = () => wide.current && hasRoom() ? Math.min(room - measure, WIDE_WIDTH) : saved
    const draw = (requested: number | null) => {
      if (!room) return
      const max = Math.floor(Math.min(drawerId ? PROJECT_MAX_WIDTH : WIDE_WIDTH, room * MAX_SHARE))
      const min = Math.min(MIN_WIDTH, max)
      // The responsive default can already exceed the cap. Dragging wider from
      // there should leave the default alone, even after reversing direction.
      const start = drag.current?.start
      const atDefault = saved === null && start !== undefined && start > max && requested !== null && requested >= start
      const width = requested === null || atDefault ? null : Math.round(Math.min(max, Math.max(min, requested)))
      if (width !== applied) {
        if (width === null) layout.style.removeProperty(PANEL_WIDTH)
        else layout.style.setProperty(PANEL_WIDTH, `${width}px`)
        applied = width
      }
      layout.toggleAttribute(OVER_DOCK, width !== null && (!Number.isFinite(measure) || 2 * width + measure > room))

      setCanWiden(hasRoom() && !wide.current && width !== max)
      if (!drawerId) return
      const visible = width ?? drawer.offsetWidth
      const next = { min: Math.min(min, visible), max: Math.max(max, visible), width: visible }
      const current = control.size
      if (current?.width === next.width && current.min === next.min && current.max === next.max) return
      control.size = next
      setSize(next)
    }

    const control: Resize = {
      size: null,
      observe() {
        settledLayout()
        const observer = new ResizeObserver(settledLayout)
        observer.observe(layout)
        // Linking a project can change the default width without resizing the window.
        if (drawerId) observer.observe(drawer)
        return () => observer.disconnect()
      },
      widen() {
        wide.current = true
        draw(preferred())
      },
      preview: draw,
      finish(cancel, start) {
        const width = control.size?.width
        if (!cancel && width !== undefined && width !== start) control.save(width)
        else draw(preferred())
      },
      save(width) {
        wide.current = false
        if (width !== saved) {
          saved = width
          try {
            if (width === null) localStorage.removeItem(STORE)
            else localStorage.setItem(STORE, String(width))
          } catch {
            // Keep the choice for this mount even if it cannot be stored.
          }
        }
        draw(saved)
      },
    }

    const settledLayout = () => {
      const width = layout.clientWidth
      if (!width) return
      room = width
      draw(drag.current?.requested ?? preferred())
    }

    resize.current = control
    return () => {
      drag.current = null
      resize.current = null
      if (applied !== null) layout.style.removeProperty(PANEL_WIDTH)
      layout.removeAttribute(OVER_DOCK)
    }
  }, [drawerId, wide])

  // Keep the last width while covered and measure once on return.
  useLayoutEffect(() => {
    if (visible && !covered) return resize.current?.observe()
  }, [visible, covered, drawerId, wide])

  const start = (event: PointerEvent<HTMLDivElement>) => {
    const width = resize.current?.size?.width
    if (event.button !== 0 || drag.current || width === undefined) return
    event.preventDefault()
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointerId: event.pointerId, x: event.clientX, start: width, requested: null }
  }

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    const requested = active.start + active.x - event.clientX
    if ((active.requested ?? active.start) === requested) return
    active.requested = requested
    resize.current?.preview(requested)
  }

  const finish = (event: PointerEvent<HTMLDivElement>, cancel: boolean) => {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    drag.current = null
    resize.current?.finish(cancel || active.requested === null, active.start)
  }

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const control = resize.current
    if (!control?.size || drag.current || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const { width, min, max } = control.size
    let next: number | null
    switch (event.key) {
      case 'ArrowLeft': next = Math.min(max, width + STEP); break
      case 'ArrowRight': next = Math.max(min, width - STEP); break
      case 'Home': next = min; break
      case 'End': next = max; break
      case 'Enter': next = null; break
      default: return
    }
    event.preventDefault()
    if (next !== width) control.save(next)
  }

  const label = `${canWiden ? 'Widen' : 'Hide'} ${toggle.name}`
  return <>
    {drawerId && <div
      className={styles.edge}
      hidden={!size}
      role="separator"
      tabIndex={0}
      aria-label="Resize project drawer"
      aria-orientation="vertical"
      aria-controls={drawerId}
      aria-valuemin={size?.min}
      aria-valuemax={size?.max}
      aria-valuenow={size?.width}
      aria-valuetext={size ? `${size.width} pixels` : undefined}
      aria-keyshortcuts="Enter"
      title="Resize project drawer. Double-click or press Enter to reset."
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={event => finish(event, false)}
      onPointerCancel={event => finish(event, true)}
      onLostPointerCapture={event => finish(event, true)}
      onKeyDown={keyDown}
      onDoubleClick={() => { if (!drag.current) resize.current?.save(null) }}
    />}
    <Button hierarchy="ghost" size="xs" iconOnly startIcon={canWiden ? <PanelRightOpen /> : <PanelRightClose />}
      aria-label={label} title={label} ref={useRefs(button, toggle.buttonRef)}
      onClick={canWiden ? () => resize.current?.widen() : toggle.collapse} />
  </>
}
