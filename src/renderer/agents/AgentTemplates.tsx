import { memo, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { Button, Input, Text, VisuallyHidden } from '@orbit/design-system'
import {
  ArrowRight, Bookmark, CalendarDays, ChevronLeft, ChevronRight, ChartNoAxesCombined, CheckCheck, CircleHelp, ClipboardCheck,
  Focus, GitFork, Handshake, Inbox, Layers, MessagesSquare, Moon, Newspaper, Search, Sunrise, Users,
  type LucideIcon,
} from 'lucide-react'
import { OrbitManagedMark } from '../board/brands'
import { searchTerms } from '../../shared/text'
import { calendarTemplate } from '../../shared/calendarAgent'
import { useWorkflowStorage } from '../plan/WorkflowState'
import library from './templates.json'
import { isProfileList, planTemplates, savedWorkflowTemplate } from './workflowTemplates'
import styles from './AgentTemplates.module.css'

export interface AgentTemplate {
  category: string
  name: string
  summary: string
  scope: string
  instructions: string
  review: string
  initialScope?: string
  formatInstructions?(scope: string, instructions: string): string
}

const icons = new Map<string, LucideIcon>([
  [calendarTemplate.name, CalendarDays], ['Overnight inbox', Inbox], ['Personal briefing', Newspaper],
  ['Focus follow-up', Focus], ['End-of-day wrap-up', Moon], ['Decision history', GitFork],
  ['Customer feedback patterns', MessagesSquare], ['Project change briefing', ChartNoAxesCombined],
  ["What's different today?", Sunrise], ['Decisions waiting on me', CircleHelp], ["Things I've delegated", CheckCheck],
  ['Sales meeting prep', Users], ['Promise tracker', Handshake], ['Quiet deals', ClipboardCheck],
])

function entry(template: AgentTemplate, savedId?: string, summary = template.summary) {
  const { name, category, scope } = template
  return {
    key: savedId === undefined ? name : 'saved-' + savedId,
    Icon: savedId === undefined ? icons.get(name) ?? Layers : Bookmark,
    summary,
    search: [name, summary, category, scope, template.initialScope].join(' ').toLowerCase(),
    template,
  }
}

const bundled = [...library, ...planTemplates].map(template => entry(template))

const pageSize = 24

function matchingGroups(entries: typeof bundled, query: string) {
  const terms = searchTerms(query.toLowerCase())
  const groups = new Map<string, typeof entries>()
  let total = 0
  for (const item of entries) {
    const label = item.template.category
    if (!groups.has(label)) groups.set(label, [])
    if (terms.every(term => item.search.includes(term))) {
      groups.get(label)!.push(item)
      total++
    }
  }
  const filters: [string, number][] = [['', total]]
  for (const [label, items] of groups) filters.push([label, items.length])
  return { groups, total, filters }
}

export interface TemplatePosition { key?: string; top: number }

interface Props {
  choose(template: AgentTemplate): void
  calendar: boolean
  editing: boolean
  scroll: RefObject<HTMLDivElement>
  position: MutableRefObject<TemplatePosition | undefined>
}

export const AgentTemplates = memo(function AgentTemplates({ choose, calendar, editing, scroll, position }: Props) {
  const { value: profiles } = useWorkflowStorage('templates', [], isProfileList)
  const entries = useMemo(() => [
    entry(calendarTemplate, undefined, calendar ? calendarTemplate.summary : calendarTemplate.draftSummary),
    ...bundled, ...profiles.map(profile => entry(savedWorkflowTemplate(profile), profile.id)),
  ], [profiles, calendar])
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [page, setPage] = useState(0)
  const search = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const previous = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = editing ? 0 : position.current?.top ?? 0
    if (!editing && position.current) {
      const target = previous.current ?? results.current
      target?.focus({ preventScroll: true })
      previous.current?.scrollIntoView({ block: 'nearest', container: 'nearest' } as ScrollIntoViewOptions)
      position.current = undefined
    }
  }, [editing, scroll, position])

  const { groups, total, filters } = useMemo(() => matchingGroups(entries, query), [entries, query])
  if (editing) return null
  const count = category ? groups.get(category)!.length : total
  const start = page * pageSize
  const end = Math.min(start + pageSize, count)
  const range = `${start + 1}–${end} of ${count}`
  // Slice across category boundaries so a page never mounts more than pageSize cards.
  const visible = new Map<string, typeof entries>()
  let offset = 0
  for (const [label, items] of groups) {
    if (category && label !== category) continue
    const slice = items.slice(Math.max(0, start - offset), end - offset)
    if (slice.length) visible.set(label, slice)
    offset += items.length
    if (offset >= end) break
  }
  function showPage(next: number) {
    if (next === 0 || (next + 1) * pageSize >= count) results.current?.focus({ preventScroll: true })
    setPage(next)
    if (scroll.current) scroll.current.scrollTop = 0
  }
  function filter(text: string, group: string) {
    setQuery(text)
    setCategory(group)
    setPage(0)
    if (scroll.current) scroll.current.scrollTop = 0
  }
  return (
    <section className={styles.library} aria-label="Agent templates">
      <header className={styles.intro}>
        <OrbitManagedMark size={64} alt="Orbit Managed" />
        <div>
          <Text as="h2" variant="heading-h2">Orbit Managed agent templates</Text>
          <Text as="div" variant="body-sm" tone="secondary">
            Choose a task, customize your agent and review its access. Run it on demand or set a schedule.
          </Text>
        </div>
      </header>
      <div className={styles.catalog}>
        <div className={styles.tools}>
          <Input ref={search} type="search" icon={<Search />} placeholder="Search templates" aria-label="Search templates"
            value={query} onChange={event => filter(event.target.value, category)} />
          <VisuallyHidden role="status">
            {count > pageSize ? range : `${count} ${count === 1 ? 'template' : 'templates'}`}
          </VisuallyHidden>
          {count > pageSize && <div className={styles.pages}>
            <Button hierarchy="ghost" iconOnly size="xs" startIcon={<ChevronLeft />} aria-label="Previous page"
              disabled={!page} onClick={() => showPage(page - 1)} />
            <Text as="span" variant="body-sm" tone="secondary" aria-hidden>{range}</Text>
            <Button hierarchy="ghost" iconOnly size="xs" startIcon={<ChevronRight />} aria-label="Next page"
              disabled={end === count} onClick={() => showPage(page + 1)} />
          </div>}
          <div className={styles.categories} role="group" aria-label="Template categories">
            {filters.map(([label, amount]) => (
              <button key={label} type="button" aria-pressed={category === label} onClick={() => filter(query, label)}>
                <Text as="span" variant="body-emphasis-sm" tone="inherit">{label || 'All templates'}</Text>
                <Text as="span" variant="body-sm" tone="secondary">{amount}</Text>
              </button>
            ))}
          </div>
          <select aria-label="Template category" value={category} onChange={event => filter(query, event.target.value)}>
            {filters.map(([label, amount]) => <option key={label} value={label}>{label || 'All templates'} ({amount})</option>)}
          </select>
        </div>
        <div className={styles.results} ref={results} tabIndex={-1} role="group" aria-label="Template results">
          {!count && <div className={styles.empty}>
            <Text variant="body-emphasis-md">No matching templates</Text>
            <Button hierarchy="secondary" size="sm" onClick={() => { filter('', ''); search.current?.focus() }}>Clear filters</Button>
          </div>}
          {Array.from(visible, ([label, items]) => (
            <section key={label} aria-label={label} data-category={label} className={styles.group}>
              <Text as="h3" variant="body-emphasis-md">{label}</Text>
              <div className={styles.grid}>
                {items.map(({ key, template, summary, Icon }) => (
                  <button key={key} type="button" className={styles.entry} ref={position.current?.key === key ? previous : undefined}
                    onClick={() => {
                      position.current = { key, top: scroll.current?.scrollTop ?? 0 }
                      choose(template)
                    }}>
                    <span className={styles.title}>
                      <Icon size={20} aria-hidden />
                      <Text as="span" variant="body-emphasis-md">{template.name}</Text>
                    </span>
                    <Text as="span" variant="body-sm" tone="secondary">{summary}</Text>
                    <Text as="span" className={styles.action} variant="body-emphasis-sm" tone="inherit">
                      {calendar && template === calendarTemplate ? 'Review hourly sync' : 'Set up draft'} <ArrowRight size={15} aria-hidden />
                    </Text>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </section>
  )
})
