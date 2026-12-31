import { memo, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { Button, Input, Text, VisuallyHidden } from '@orbit/design-system'
import {
  ArrowRight, Bookmark, CalendarDays, ChevronLeft, ChevronRight, ChartNoAxesCombined, CheckCheck, CircleHelp, ClipboardCheck,
  Focus, GitFork, Handshake, Inbox, Layers, MessagesSquare, Moon, Newspaper, Search, Sunrise, Users,
  type LucideIcon,
} from 'lucide-react'
import { OrbitManagedMark } from '../board/brands'
import type { AgentDraft, DraftList } from '../../shared/portableAgents'
import { searchTerms } from '../../shared/text'
import { calendarTemplate } from '../../shared/calendarAgent'
import { useWorkflowStorage } from '../plan/WorkflowState'
import library from '../../shared/templates.json'
import { innovationWorkflow } from '../../shared/innovationWorkflow'
import { isProfileList, legacyTemplateKey, planTemplates, savedWorkflowTemplate, type AgentTemplate } from '../../shared/workflowTemplates'
import { InnovationTemplate } from './InnovationTemplate'
import styles from './AgentTemplates.module.css'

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
    category,
    Icon: savedId === undefined ? icons.get(name) ?? Layers : Bookmark,
    summary,
    search: [name, summary, category, scope, template.initialScope].join(' ').toLowerCase(),
    template,
  }
}

const bundled = [...library, ...planTemplates].map(template => entry(template))
const innovationEntry = {
  key: 'workflow-customer-feedback',
  category: innovationWorkflow.category,
  workflow: true,
  search: [innovationWorkflow.name, innovationWorkflow.category, innovationWorkflow.summary,
    ...innovationWorkflow.roles.flatMap(({ template }) => [template.name, template.summary, template.scope]),
    ...innovationWorkflow.decisions.map(({ label }) => label), innovationWorkflow.trial].join(' ').toLowerCase(),
}
type CatalogEntry = ReturnType<typeof entry> | typeof innovationEntry

const pageSize = 24

function matchingGroups(entries: CatalogEntry[], query: string) {
  const terms = searchTerms(query.toLowerCase())
  const groups = new Map<string, typeof entries>()
  let total = 0
  for (const item of entries) {
    const label = item.category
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
  choose(template: AgentTemplate, key: string): void
  manage(draft: AgentDraft): void
  onWorkflow?: (name: string, roleNames: string[]) => void
  drafts: AgentDraft[]
  schedules: DraftList['localSchedules']
  calendarAgentId?: string
  loading: boolean
  calendar: boolean
  editing: boolean
  scroll: RefObject<HTMLDivElement>
  position: MutableRefObject<TemplatePosition | undefined>
}

export const AgentTemplates = memo(function AgentTemplates({
  choose, manage, onWorkflow, drafts, schedules, calendarAgentId, calendar, loading, editing, scroll, position,
}: Props) {
  const installed = useMemo(() => {
    const matches = new Map<string, AgentDraft>()
    // The list is newest first. A paused or manual configuration is still installed.
    for (const draft of drafts) {
      if (draft.imported || !schedules || !Object.hasOwn(schedules, draft.id)) continue
      // An edited calendar report must leave Plan's hourly setup available.
      const key = draft.id === calendarAgentId ? calendarTemplate.name : draft.templateKey ?? legacyTemplateKey(draft)
      if (calendar && key === calendarTemplate.name && draft.id !== calendarAgentId) continue
      if (key && !matches.has(key)) matches.set(key, draft)
    }
    return matches
  }, [drafts, schedules, calendarAgentId, calendar])
  const { value: profiles } = useWorkflowStorage('templates', [], isProfileList)
  const includeWorkflows = !!onWorkflow
  const entries = useMemo<CatalogEntry[]>(() => [
    ...(includeWorkflows ? [innovationEntry] : []),
    entry(calendarTemplate, undefined, calendar ? calendarTemplate.summary : calendarTemplate.draftSummary),
    ...bundled, ...profiles.map(profile => entry(savedWorkflowTemplate(profile), profile.id)),
  ], [profiles, calendar, includeWorkflows])
  const [query, setQuery] = useState('')
  const [selectedCategory, setCategory] = useState('')
  const [workflowOpen, setWorkflowOpen] = useState(false)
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
  if (loading) return <Text role="status" variant="body-sm" tone="secondary">Checking installed agents…</Text>
  const category = groups.has(selectedCategory) ? selectedCategory : ''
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
  function remember(key: string) {
    position.current = { key, top: scroll.current?.scrollTop ?? 0 }
  }
  return (
    <section className={styles.library} aria-label="Agent templates">
      <header className={styles.intro}>
        <OrbitManagedMark size={64} alt="Orbit Managed" />
        <div>
          <Text as="h2" variant="heading-h2">Orbit Managed Agent Templates</Text>
          <Text as="div" variant="body-sm" tone="secondary">
            {includeWorkflows ? 'Set up an agent for a task or arrange agents in a workflow.'
              : 'Choose a task, customize your agent and review its access. Run it on demand or set a schedule.'}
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
                {items.map(item => {
                  const { key } = item
                  const returnFocus = position.current?.key === key ? previous : undefined
                  if ('workflow' in item) return onWorkflow && <InnovationTemplate key={key} drafts={drafts}
                    open={workflowOpen} toggle={() => setWorkflowOpen(!workflowOpen)} buttonRef={returnFocus}
                    choose={(template, roleKey) => { remember(key); choose(template, roleKey) }} onWorkflow={onWorkflow} />
                  const { template, summary, Icon } = item
                  const draft = installed.get(key)
                  return <button key={key} type="button" className={styles.entry} ref={returnFocus}
                    onClick={() => {
                      remember(key)
                      if (draft) manage(draft)
                      else choose(template, key)
                    }}>
                    <span className={styles.title}>
                      <Icon size={20} aria-hidden />
                      <Text as="span" variant="body-emphasis-md">{template.name}</Text>
                      {draft && <span className={styles.installed}><OrbitManagedMark size={20} /> Installed</span>}
                    </span>
                    <Text as="span" variant="body-sm" tone="secondary">{summary}</Text>
                    <Text as="span" className={styles.action} variant="body-emphasis-sm" tone="inherit">
                      {draft ? 'Manage' : 'Install'} <ArrowRight size={15} aria-hidden />
                    </Text>
                  </button>
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
    </section>
  )
})
