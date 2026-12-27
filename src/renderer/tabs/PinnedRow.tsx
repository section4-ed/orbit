import { Button, DropdownMenu, Text, VisuallyHidden, useDropdown } from '@orbit/design-system'
import { ArrowUpRight, Globe, Layers, Pin, X } from 'lucide-react'
import { useImperativeHandle, type Ref, useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DragEvent, MouseEvent, ReactNode, RefObject } from 'react'
import type { SitePin } from '../../shared/siteGroups'
import { sessionKey } from '../../shared/thread'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useAction } from '../state/useAction'
import { useBridgeRead } from '../state/useBridgeRead'
import { CardIcon } from '../board/status'
import { TicketMark } from '../board/TicketChip'
import { placementLook } from '../board/look'
import { toggleBookmark, useBookmarkList, type Bookmark } from './bookmarks'
import { moveTo } from './moveTo'
import type { PinnedTab } from './pinnedTabs'
import { TabTitle } from './TabTitle'
import styles from './PinnedRow.module.css'
import { rovingFocus } from './rovingFocus'
import { TabMenu } from './TabMenu'

export interface PinnedRowProps {
  bridge: Pick<OrbitBridge, 'sites' | 'onChange'>
  /** Pinned cards as tabs, in pin order. */
  pins: PinnedTab[]
  /** The card key of the pinned tab standing for what is on screen; null when none does. */
  selected: string | null
  /** A pinned tab was picked, by its card key. */
  onOpen(key: string): void
  /** Moves a pinned tab to just before another pinned tab (by card key), or to the end (null). */
  onMove(key: string, beforeKey: string | null): void
  /** Unpins a pinned tab's card, which removes the tab. */
  onUnpin(key: string): void
  /** Opens the saved assistant message. */
  onBookmark?(bookmark: Bookmark): void
  /** Renders the draft list while its tab is shown. */
  renderDrafts?(close: () => void): ReactNode
  start?: ReactNode
  trail?: ReactNode
  end?: ReactNode
  blocked?: boolean
  openPins?: Ref<() => void>
  settingsOpen?: boolean
}

const keyAt = (target: EventTarget): string | null =>
  (target as Element).closest?.('[role="tab"][data-pin]')?.getAttribute('data-pin') ?? null

/** Pins stay in their own dropdown so the path can use the whole row. */
export function PinnedRow({ start, trail, end, blocked, ...props }: PinnedRowProps) {
  const { open, setOpen, close, rootRef, triggerRef, onMenuKeyDown } = useDropdown()
  const popoverId = useId()
  useImperativeHandle(props.openPins, () => () => setOpen(true), [setOpen])
  useEffect(() => {
    if (props.settingsOpen) setOpen(false)
  }, [props.settingsOpen, setOpen])
  const waiting = props.pins.filter(({ card }) => card.column === 'needs_you').length
  useEffect(() => {
    if (blocked) return setOpen(false)
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'p' ||
          e.defaultPrevented || e.isComposing || document.querySelector('[role="dialog"]')) return
      e.preventDefault()
      if (open) close()
      else setOpen(true)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [blocked, open, close, setOpen])
  return (
    <div className={styles.bar}>
      <div ref={rootRef} className={styles.anchor} onKeyDown={onMenuKeyDown} onBlur={(event) => {
        if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}>
        <Button
          ref={triggerRef}
          hierarchy="ghost"
          size="sm"
          iconOnly
          startIcon={<Pin />}
          aria-label="Pins"
          aria-description={waiting ? `${waiting} ${waiting === 1 ? 'pin needs' : 'pins need'} attention` : undefined}
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          title="Pins (⌘P)"
          onClick={() => setOpen(!open)}
        />
        {waiting > 0 && <span className={styles.badge} aria-hidden>{waiting}</span>}
        {open && <PinsPopover {...props} id={popoverId} anchorRef={rootRef} close={close} />}
      </div>
      {start}
      {trail}
      {end && <div className={styles.end}>{end}</div>}
    </div>
  )
}

const sections = ['Pinned', 'Bookmarks', 'Drafts'] as const

type PopoverRefs = { anchorRef: RefObject<HTMLDivElement>; popoverRef: RefObject<HTMLDivElement> }

function PinsPopover({ id, anchorRef, close, ...props }: PinnedRowProps & Pick<PopoverRefs, 'anchorRef'> & { id: string; close(): void }) {
  const [section, setSection] = useState<typeof sections[number]>('Pinned')
  const popoverRef = useRef<HTMLDivElement>(null)
  return (
    <DropdownMenu className={styles.dropdown} id={id} ref={popoverRef}>
      <div className={styles.heading}>
        <div role="tablist" aria-label="Pins sections" className={styles.sections} onKeyDown={rovingFocus}>
          {sections.map(name => (
            <button
              key={name}
              type="button"
              role="tab"
              id={`${id}-${name}`}
              aria-controls={`${id}-panel`}
              aria-selected={name === section}
              tabIndex={name === section ? 0 : -1}
              className={styles.section}
              onClick={(event) => {
                event.currentTarget.focus()
                setSection(name)
              }}
            >
              <Text as="span" variant="body-emphasis-sm" tone="inherit">{name}</Text>
            </button>
          ))}
        </div>
        <Text as="span" variant="body-xs" tone="tertiary">⌘P</Text>
      </div>
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${section}`} className={styles.panel} tabIndex={-1}>
        {section === 'Pinned' && <PinList {...props} anchorRef={anchorRef} popoverRef={popoverRef} close={close} />}
        {section === 'Bookmarks' && <BookmarkList onBookmark={props.onBookmark} close={close} />}
        {section === 'Drafts' && <div className={styles.row}>
          {props.renderDrafts?.(close) ?? <Text variant="body-sm" tone="tertiary" className={styles.empty}>No drafts yet</Text>}
        </div>}
      </div>
    </DropdownMenu>
  )
}

const bookmarkDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

function BookmarkList({ onBookmark, close }: Pick<PinnedRowProps, 'onBookmark'> & { close(): void }) {
  const bookmarks = useBookmarkList()
  return (
    <div className={styles.row}>
      {bookmarks.length === 0 ? <Text variant="body-sm" tone="tertiary" className={styles.empty}>No bookmarks yet</Text> : (
        <ul className={styles.bookmarks} aria-label="Saved messages">
          {bookmarks.map(bookmark => {
            const { ref, messageId, title, snippet, savedAt } = bookmark
            const date = new Date(savedAt)
            const details = <>
              <Text as="span" variant="body-emphasis-sm" className={styles.bookmarkTitle}>{title}</Text>
              <Text as="time" variant="body-xs" tone="tertiary" dateTime={date.toISOString()}>{bookmarkDate.format(date)}</Text>
              <Text as="span" variant="body-sm" tone="secondary" className={styles.snippet}>{snippet}</Text>
            </>
            return (
              <li key={JSON.stringify([sessionKey(ref), messageId])} className={styles.bookmark}>
                {onBookmark ? (
                  <button type="button" className={`${styles.tab} ${styles.bookmarkDetails}`} onClick={() => { close(); onBookmark(bookmark) }}>
                    {details}
                  </button>
                ) : <div className={styles.bookmarkDetails}>{details}</div>}
                <Button
                  hierarchy="ghost"
                  size="sm"
                  iconOnly
                  startIcon={<X />}
                  aria-label={`Remove bookmark for ${title}`}
                  title="Remove bookmark"
                  onClick={(event) => {
                    if (event.currentTarget === document.activeElement) {
                      event.currentTarget.closest<HTMLElement>('[role="tabpanel"]')?.focus({ preventScroll: true })
                    }
                    toggleBookmark(bookmark)
                  }}
                />
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

const sitesChanged = (e: ChangeEvent) => e.kind === 'sites' || (e.kind === 'siteGroups' && e.pinKey !== undefined)
const failedRead: SitePin[] = []

function PinList({ bridge, pins, selected, onOpen, onMove, onUnpin, anchorRef, popoverRef, close }: PinnedRowProps & PopoverRefs & { close(): void }) {
  // Only the visible Pinned tab needs site shortcuts. The hub resolves links without refreshing providers.
  const sites = useBridgeRead(bridge.onChange, bridge.sites.pins, sitesChanged, { retryFallback: failedRead })
  const action = useAction()
  const [menu, setMenu] = useState<{ site: boolean; key: string; x: number; y: number } | null>(null)
  const closeMenu = useCallback(() => {
    setMenu(null)
    rowRef.current?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]')?.focus()
  }, [])
  // The pinned tab being dragged; while there is one, the row holds still (its data-dragging, PinnedRow.module.css).
  const dragging = useRef<string | null>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const drag = (key: string | null) => {
    dragging.current = key
    rowRef.current?.toggleAttribute('data-dragging', key !== null)
  }
  const keys = pins.map((p) => p.card.key)
  // The leading tabs (the dot's) never move, and nothing moves before them.
  const leads = pins.filter((p) => p.card.lead).length
  const leading = (key: string) => keys.indexOf(key) < leads
  /** Moves the pin within the displayed stops and saves it before the stop that follows it, or last. */
  const move = (key: string, to: number) => {
    if (leading(key)) return
    const moved = moveTo(keys, key, Math.max(to, leads))
    onMove(key, moved[moved.indexOf(key) + 1] ?? null)
  }

  const order = [...keys, ...(sites ?? []).map(s => s.pinKey)].join('\n')
  useEffect(() => {
    const row = rowRef.current
    if (!row) return
    const active = row.querySelector<HTMLElement>('[role="tab"][tabindex="0"]')
    if (row === document.activeElement || !popoverRef.current?.contains(document.activeElement)) {
      (active ?? row).focus({ preventScroll: true })
    }
    if (selected) active?.scrollIntoView?.({ block: 'nearest', container: 'nearest' } as ScrollIntoViewOptions)
  }, [selected, order, popoverRef])

  // A pin that leaves the row while dragged takes its dragend with it (a detached tab's events never reach the row).
  useEffect(() => {
    if (dragging.current !== null && !keys.includes(dragging.current)) drag(null)
  }, [order]) // eslint-disable-line react-hooks/exhaustive-deps

  const handlers = {
    onContextMenu: (e: MouseEvent) => {
      const target = (e.target as Element).closest<HTMLElement>('[role="tab"]')
      const key = target?.dataset.pin ?? target?.dataset.sitePin
      if (!target || !key) return
      e.preventDefault()
      const tab = target.getBoundingClientRect()
      // A keyboard-opened menu has no pointer position; it opens under the tab.
      const fromKeyboard = e.clientX === 0 && e.clientY === 0
      setMenu({ key, site: !!target.dataset.sitePin, x: Math.min(fromKeyboard ? tab.left : e.clientX, window.innerWidth - 220), y: Math.min(fromKeyboard ? tab.bottom : e.clientY, window.innerHeight - 160) })
    },
    onDragStart: (e: DragEvent) => {
      drag(keyAt(e.target))
      if (dragging.current) e.dataTransfer.effectAllowed = 'move'
    },
    onDragOver: (e: DragEvent) => {
      if (dragging.current && keyAt(e.target)) e.preventDefault()
    },
    onDrop: (e: DragEvent) => {
      const target = keyAt(e.target)
      const from = dragging.current
      drag(null)
      if (!from || !target || from === target) return
      e.preventDefault()
      move(from, keys.indexOf(target))
    },
    // A drag let go anywhere else ends here too, so a later drag from outside the row moves no pin.
    onDragEnd: () => drag(null),
  }

  // A menu whose pin has left the row closes, so it never reopens on its own.
  const menuSite = menu?.site && sites?.find(s => s.pinKey === menu.key)
  const menuPin = menu && !menu.site ? pins.find(p => p.card.key === menu.key) : undefined
  const menuShown = Boolean(menuSite || menuPin)
  useEffect(() => {
    if (menu && !menuShown) setMenu(null)
  }, [menu, menuShown])

  const menuIndex = menuPin ? keys.indexOf(menuPin.card.key) : -1

  // One keyboard stop: the selected tab, or the first.
  const stop = pins.find((p) => p.card.key === selected)?.card.key ?? pins[0]?.card.key

  return (
    <>
      <div ref={rowRef} className={styles.row} tabIndex={-1}>
        {sites === failedRead && <Text as="p" variant="body-sm" role="alert">Couldn’t load pinned sites.</Text>}
        {action.error && <Text as="p" variant="body-sm" tone="system-destructive" role="alert">{action.error}</Text>}
        {!pins.length && sites !== failedRead && !sites?.length && (
          <Text as="p" variant="body-sm" tone="tertiary" className={styles.empty}>{sites ? 'No pins yet' : 'Loading pins…'}</Text>
        )}
        {(pins.length > 0 || !!sites?.length) && (
          <div role="tablist" aria-label="Pinned" aria-orientation="vertical" className={styles.list} onKeyDown={rovingFocus} {...handlers}>
            {pins.map((p) => {
              const key = p.card.key
              const active = key === selected
              return (
                <button
                  key={key}
                  role="tab"
                  data-pin={key}
                  aria-selected={active}
                  tabIndex={key === stop ? 0 : -1}
                  draggable={!p.card.lead}
                  className={styles.tab}
                  title={p.title}
                  onClick={() => { close(); onOpen(key) }}
                >
                  <PinnedFace tab={p} active={active} />
                </button>
              )
            })}
            {sites?.map((site, index) => (
              <button
                key={`site:${site.pinKey}`}
                role="tab"
                data-site-pin={site.pinKey}
                aria-selected={false}
                aria-description={site.url}
                tabIndex={!stop && index === 0 ? 0 : -1}
                className={styles.tab}
                title={site.url}
                onClick={async () => {
                  if (await action.run(() => bridge.sites.open(site.key)) && rowRef.current) close()
                }}
              >
                <Globe size={14} aria-hidden />
                <TabTitle title={site.title} emphasis={false} iconOnly={false} />
                <ArrowUpRight size={14} aria-hidden className={styles.external} />
              </button>
            ))}
          </div>
        )}
      </div>
      {/* Context menus sit outside the popover so its positioning and overflow cannot clip them. */}
      {menu && menuSite && anchorRef.current && createPortal(
        <TabMenu
          x={menu.x}
          y={menu.y}
          label={`${menuSite.title} site`}
          onClose={closeMenu}
          items={[{ label: 'Unpin', onSelect: () => void action.run(() => bridge.sites.pin(menuSite.pinKey, false)) }]}
        />, anchorRef.current
      )}
      {menu && menuPin && anchorRef.current && createPortal(
        <TabMenu
          x={menu.x}
          y={menu.y}
          label={`${menuPin.title} tab`}
          onClose={closeMenu}
          items={[
            { label: 'Move up', disabled: menuIndex <= leads, onSelect: () => move(menuPin.card.key, menuIndex - 1) },
            { label: 'Move down', disabled: menuIndex < leads || menuIndex === keys.length - 1, onSelect: () => move(menuPin.card.key, menuIndex + 1) },
            { label: 'Unpin', onSelect: () => onUnpin(menuPin.card.key) },
          ]}
        />, anchorRef.current
      )}
    </>
  )
}

/**
 * A pinned tab's face: a session its status icon and title; a group its status icon, the group mark and its label. Its
 * status is read out after its title.
 */
function PinnedFace({ tab, active }: { tab: PinnedTab; active: boolean }) {
  const { card } = tab
  const row = card.kind === 'group' ? null : card.kind === 'child' ? card.row : card.family.row
  // CardIcon reads out new output itself.
  const { spoken } = placementLook(card)
  return (
    <>
      <CardIcon column={card.column} unseen={card.unseen} background={card.background} jobs={card.jobs} />
      {card.kind === 'group' && <Layers size={14} aria-hidden className={styles.groupMark} />}
      {/* Read only: the tab is the button. */}
      {row && <TicketMark tickets={row.tickets} />}
      <TabTitle title={tab.title} emphasis={active} iconOnly={false} />
      {spoken && <VisuallyHidden>{`, ${spoken}`}</VisuallyHidden>}
    </>
  )
}
