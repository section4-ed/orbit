import { Button, HStack, Text } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { dayLabel } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import type { CleanupReview, CleanupStatus, TaskCleanupApi } from '../../shared/taskCleanup'
import { plural } from '../../shared/text'
import { useCovered } from '../state/covered'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { KIND_WORDS } from './TaskSections'
import styles from './TaskCleanup.module.css'

const KINDS = ['yours', 'check', 'agent'] as const
const PAGE_SIZE = 25

type Action = 'review' | 'dismiss' | 'save'
type Props = { api: TaskCleanupApi; status: CleanupStatus }

export function TaskCleanup(props: Props) {
  const { status } = props
  return <CleanupNotice key={status.state === 'offer' ? 'offer' : `undo:${status.batchId}`} {...props} />
}

function CleanupNotice({ api, status }: Props) {
  const covered = useCovered()
  const [open, setOpen] = useState(false)
  const [review, setReview] = useState<(CleanupReview & { offerCount: number }) | null>(null)
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set())
  const [page, setPage] = useState(0)
  const [busy, setBusy] = useState<Action | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [complete, setComplete] = useState(false)
  const pending = useRef<{ action: Action } | null>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => () => { pending.current = null }, [])
  useLayoutEffect(() => {
    if (open && error) cancel.current?.focus()
  }, [open, error])

  // The identity also lets Cancel abandon a read and reopen while the old promise settles.
  async function run<T>(action: Action, work: () => Promise<T>, success: (value: T) => void, fallback: string) {
    if (pending.current) return
    const request = { action }
    pending.current = request
    setBusy(action)
    setError(null)
    try {
      const result = await work()
      if (pending.current === request) success(result)
    } catch (err) {
      if (pending.current === request) {
        if (action === 'dismiss') setReview(null)
        setError(errorMessage(err, fallback) || fallback)
      }
    } finally {
      if (pending.current === request) {
        pending.current = null
        setBusy(null)
      }
    }
  }

  function loadReview() {
    void run('review', () => {
      cancel.current?.focus()
      setReview(null)
      setPage(0)
      return api.review()
    }, ({ token, items }) => {
      const eligible = new Set(items.map(item => item.id))
      setKept(previous => new Set([...previous].filter(id => eligible.has(id))))
      const groups: Record<typeof KINDS[number], CleanupReview['items']> = { yours: [], check: [], agent: [] }
      for (const item of items) groups[item.kind].push(item)
      setReview({ token, items: KINDS.flatMap((kind) => groups[kind]), offerCount: status.count })
    }, 'Could not load tasks for review.')
  }

  function closeReview() {
    if (pending.current && pending.current.action !== 'review') return
    pending.current = null
    setOpen(false)
    setBusy(null)
    setReview(null)
    setKept(new Set())
    setError(null)
  }

  function finishNotice() {
    setOpen(false)
    setComplete(true)
  }

  function keepAll() {
    void run('save', () => api.keep(), finishNotice, 'Could not keep all tasks.')
  }

  const changed = review !== null && review.offerCount !== status.count
  const total = review?.items.length ?? 0
  const dismissCount = review ? total - kept.size : 0
  const saving = busy !== null && busy !== 'review'

  function dismiss() {
    if (!review || changed || dismissCount < 1) return
    void run('dismiss', () => api.dismiss(review.token, review.items.filter((item) => !kept.has(item.id)).map((item) => item.id)),
      finishNotice, 'Could not dismiss tasks.')
  }

  function toggleKeep(id: string, keep: boolean) {
    setKept((current) => {
      const next = new Set(current)
      if (keep) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function goToPage(next: number) {
    setPage(next)
    if (list.current) {
      list.current.scrollTop = 0
      list.current.focus({ preventScroll: true })
    }
  }

  const failure = error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>
  if (complete) return null
  if (status.state === 'undo') {
    const { batchId, count } = status
    return (
      <section className={styles.notice} aria-label="Tasks cleanup">
        <Text variant="body-xs" tone="secondary" role="status">{`Dismissed ${plural(count, 'task', 'tasks')}.`}</Text>
        <HStack align="center" gap="gap-sm">
          <Button hierarchy="link" size="xs" disabled={busy !== null} onClick={() => void run('save', () => api.undo(batchId), finishNotice, 'Could not undo cleanup.')}>
            Undo
          </Button>
          <Button size="xs" hierarchy="ghost" className={styles.close} iconOnly startIcon={<X />} aria-label="Close cleanup notice and end undo"
            title="Close and end undo" disabled={busy !== null}
            onClick={() => void run('save', () => api.finish(batchId), finishNotice, 'Could not close cleanup notice.')} />
        </HStack>
        {failure}
      </section>
    )
  }

  const start = page * PAGE_SIZE
  const visible = review?.items.slice(start, start + PAGE_SIZE) ?? []
  return (
    <Dialog.Root open={open} onOpenChange={(showing) => {
      if (!showing) closeReview()
      else if (!pending.current) {
        setOpen(true)
        loadReview()
      }
    }}>
      <section className={styles.notice} aria-label="Tasks cleanup">
        <Text variant="body-xs" tone="secondary">{`${plural(status.count, 'older task', 'older tasks')} to review`}</Text>
        <HStack align="center" gap="gap-lg">
          <Dialog.Trigger asChild>
            <Button hierarchy="link" size="xs" disabled={busy !== null}>Review</Button>
          </Dialog.Trigger>
          <Button hierarchy="link" size="xs" title="Permanently skip this cleanup review" disabled={busy !== null} onClick={keepAll}>
            Keep all
          </Button>
        </HStack>
        {!open && failure}
      </section>
      {open && !covered && (
        <DialogPortal>
          <Dialog.Overlay className={dialog.overlay} />
          <Dialog.Content className={`${dialog.content} ${styles.content}`} aria-modal="true"
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              cancel.current?.focus()
            }}
            onInteractOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => { if (event.isComposing || saving) event.preventDefault() }}>
            <Dialog.Title asChild>
              <Text as="h2" variant="heading-h3" className={styles.heading}>Review older tasks</Text>
            </Dialog.Title>
            <Dialog.Description asChild>
              <Text variant="body-sm" tone="secondary">
                Get a briefing with a connected ChatGPT dot or customize Personal briefing in Agents → Templates.
                Review tasks Orbit added automatically before this upgrade. Manual, accepted and sent tasks stay, as do newer changes and tasks with reminders. Task automation continues as before.
              </Text>
            </Dialog.Description>
            {busy === 'review' && <Text variant="body-sm" role="status">Loading tasks…</Text>}
            {failure}
            {changed && <Text variant="body-sm" role="status">The cleanup offer changed. Reload tasks to review the current list.</Text>}
            {busy === null && (!review || changed) && (
              <div><Button hierarchy="secondary" size="xs" onClick={loadReview}>Reload tasks</Button></div>
            )}
            {review && !changed && (total === 0 ? (
              <Text variant="body-sm" role="status">There are no older tasks to dismiss.</Text>
            ) : (
              <>
                <Text variant="body-sm" tone="secondary">
                  Check Keep for any task you want to retain. Dismiss applies to unchecked tasks on every page.
                </Text>
                <div className={styles.list} ref={list} tabIndex={0} role="region" aria-label="Tasks to review">
                  {KINDS.map((kind) => {
                    const items = visible.filter((item) => item.kind === kind)
                    if (!items.length) return null
                    return (
                      <div key={kind} className={styles.group}>
                        <Text as="h3" variant="body-emphasis-sm" className={styles.heading}>{KIND_WORDS[kind].place}</Text>
                        <ul className={styles.rows} aria-label={KIND_WORDS[kind].place}>
                          {items.map((item) => (
                            <li key={item.id} className={styles.row}>
                              <label className={styles.keep}>
                                <input type="checkbox" aria-label={`Keep ${item.text}`} checked={kept.has(item.id)}
                                  disabled={saving} onChange={(event) => toggleKeep(item.id, event.target.checked)} />
                                <Text as="span" variant="body-sm" tone="secondary">Keep</Text>
                              </label>
                              <div className={styles.task}>
                                <Text as="span" variant="body-sm" tone="primary">{item.text}</Text>
                                {item.dueOn && (
                                  <Text as="span" variant="body-sm" tone="secondary">Due <time dateTime={item.dueOn}>
                                    {dayLabel(item.dueOn, item.dueOn, true)}
                                  </time></Text>
                                )}
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )
                  })}
                </div>
                {total > PAGE_SIZE && (
                  <HStack gap="gap-lg" align="center" wrap>
                    <Text variant="body-sm" tone="secondary" role="status" className={styles.message}>
                      {`${start + 1}–${start + visible.length} of ${total} tasks`}
                    </Text>
                    <Button size="xs" disabled={page === 0 || saving} onClick={() => goToPage(page - 1)}>Previous</Button>
                    <Button size="xs" disabled={start + visible.length >= total || saving} onClick={() => goToPage(page + 1)}>Next</Button>
                  </HStack>
                )}
              </>
            ))}
            <HStack gap="gap-lg" align="center" justify="end" wrap>
              <Dialog.Close asChild>
                <Button hierarchy="ghost" size="sm" ref={cancel} disabled={saving}>Cancel</Button>
              </Dialog.Close>
              <Button size="sm" disabled={busy !== null} title="Permanently skip this cleanup review" onClick={keepAll}>Keep all</Button>
              <Button hierarchy="destructive" size="sm" disabled={busy !== null || changed || dismissCount < 1} onClick={dismiss}>
                {busy === 'dismiss' ? 'Dismissing…' : `Dismiss ${changed ? 0 : dismissCount}`}
              </Button>
            </HStack>
          </Dialog.Content>
        </DialogPortal>
      )}
    </Dialog.Root>
  )
}
