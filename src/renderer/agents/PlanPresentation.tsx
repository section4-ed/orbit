import { useId, useRef, useState, type ReactNode } from 'react'
import { Text, ToggleGroup } from '@orbit/design-system'
import { asStructured, compilePlan, type PlanSections } from '../../shared/agentPlan'
import type { AgentPlan } from '../../shared/portableAgents'
import styles from './Plan.module.css'

export const planLabels = {
  objective: 'Objective',
  sources: 'Sources',
  steps: 'Steps',
  rules: 'Rules',
  examples: 'Examples',
  output: 'Output',
  boundaries: 'Boundaries',
  successCriteria: 'Success criteria',
  instructions: 'Additional instructions',
} as const

export function CompiledPrompt({ prompt, id }: { prompt: string; id?: string }) {
  return (
    <details className={styles.preview}>
      <summary id={id}>Compiled prompt</summary>
      {prompt.trim() ? <pre className={styles.prompt} aria-label="Compiled prompt text">{prompt}</pre> : <p>The prompt is empty.</p>}
    </details>
  )
}

type SectionValue = PlanSections[keyof PlanSections]

function hasContent(value: SectionValue) {
  return typeof value === 'string' ? !!value.trim() : value.length > 0
}

function SectionContent({ field, value }: { field: keyof typeof planLabels | 'name'; value: SectionValue }) {
  if (!hasContent(value)) return <p className={styles.empty}>Empty</p>
  if (typeof value === 'string') return <p className={styles.prose}>{value}</p>
  const List = field === 'steps' || field === 'rules' || field === 'examples' ? 'ol' : 'ul'
  return (
    <List className={styles.list}>
      {value.map((item, index) => (
        <li key={index} className={styles.prose}>
          {typeof item === 'string' ? item : 'when' in item
            ? <PlanPair first="When" firstValue={item.when} second="Then" secondValue={item.then} />
            : <PlanPair first="Input" firstValue={item.input} second="Expected" secondValue={item.expected} />}
        </li>
      ))}
    </List>
  )
}

export function PlanPair({ first, firstValue, second, secondValue }: {
  first: string
  firstValue: string
  second: string
  secondValue: string
}) {
  return (
    <dl className={styles.pair}>
      <div><dt>{first}</dt><dd>{firstValue}</dd></div>
      <div><dt>{second}</dt><dd>{secondValue}</dd></div>
    </dl>
  )
}

export function PlanPresentation({ plan, previous, review }: {
  plan: AgentPlan
  previous?: AgentPlan
  review?: { revision: number; context: ReactNode }
}) {
  const [changesOnly, setChangesOnly] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const id = useId()
  if (!previous && plan.schemaVersion === 2) return <Text as="p" variant="body-md" className={styles.prose}>{plan.instructions}</Text>

  const values = { name: plan.name, ...asStructured(plan).plan, instructions: plan.instructions }
  const prior = previous && { name: previous.name, ...asStructured(previous).plan, instructions: previous.instructions }
  const labels = { name: 'Name', ...planLabels }
  const formatChanged = previous && previous.schemaVersion !== plan.schemaVersion
  const sections = (Object.keys(labels) as (keyof typeof labels)[]).flatMap(field => {
    const value = values[field]
    const before = prior?.[field]
    const change = before === undefined || JSON.stringify(before) === JSON.stringify(value)
      ? null : !hasContent(before) ? 'Added' : !hasContent(value) ? 'Removed' : 'Changed'
    if (!change && (field === 'name' || !hasContent(value))) return []
    return [{ field, label: field === 'instructions' && plan.schemaVersion === 2 ? 'Instructions' : labels[field], value, before, change }]
  })
  const changes = sections.filter(section => section.change)
  const visible = changesOnly ? changes : sections

  function jump(field: string) {
    const target = field === 'top' ? body.current : document.getElementById(`${id}-${field}`)
    if (!target) return
    if (target === body.current) target.scrollTop = 0
    const prompt = target.closest('details')
    if (prompt) prompt.open = true
    target.focus({ preventScroll: true })
    // A pinned heading can already be visible halfway through its section.
    const start = target.closest('section') ?? target
    start.scrollIntoView({ block: 'start', container: 'nearest' } as ScrollIntoViewOptions)
  }

  const content = (
    <div className={styles.presentation} ref={body} role={review && "region"}
      tabIndex={review ? 0 : undefined} aria-label={review && "Plan comparison"}>
      {review?.context}
      {formatChanged && <p>Plan format changed to {plan.schemaVersion === 3 ? 'structured sections' : 'instructions'}.</p>}
      {previous && !formatChanged && !changes.length && <p>No plan changes.</p>}
      {visible.map(({ field, label, value, before, change }) => (
        <section key={field} className={styles.readSection} aria-labelledby={`${id}-${field}`}>
          <div className={styles.sectionHead}>
            <Text as="h4" variant={review ? "body-emphasis-md" : "body-emphasis-sm"} id={`${id}-${field}`} tabIndex={review ? -1 : undefined}>
              {label}
            </Text>
            {change && <span className={styles.change}>{change}</span>}
          </div>
          {change && before !== undefined ? (
            <dl className={styles.comparison}>
              <div><dt>Before</dt><dd><SectionContent field={field} value={before} /></dd></div>
              <div><dt>After</dt><dd><SectionContent field={field} value={value} /></dd></div>
            </dl>
          ) : <SectionContent field={field} value={value} />}
        </section>
      ))}
      {plan.schemaVersion === 3 && <CompiledPrompt id={`${id}-prompt`} prompt={compilePlan(plan)} />}
    </div>
  )
  if (!review) return content
  return (
    <div className={styles.revision}>
      <div className={styles.tools}>
        <Text as="h3" variant="body-emphasis-md">Plan · Revision {review.revision}</Text>
        {changes.length > 0 && changes.length < sections.length && (
          <ToggleGroup aria-label="Plan sections" items={[
            { value: 'all', label: 'All sections' },
            { value: 'changes', label: `Changes only (${changes.length})` },
          ]} value={changesOnly ? 'changes' : 'all'} onValueChange={value => {
            setChangesOnly(value === 'changes')
            if (body.current) body.current.scrollTop = 0
          }} />
        )}
        <select aria-label="Jump to section" value="" onChange={event => jump(event.target.value)}>
          <option value="" disabled>Jump to section</option>
          <option value="top">Back to top</option>
          {visible.map(({ field, label, change }) => (
            <option key={field} value={field}>{label} · {change ?? 'Unchanged'}</option>
          ))}
          <option value="prompt">View compiled prompt</option>
        </select>
      </div>
      {content}
    </div>
  )
}
