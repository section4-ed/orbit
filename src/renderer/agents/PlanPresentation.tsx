import { useId } from 'react'
import { Text } from '@orbit/design-system'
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

export function CompiledPrompt({ prompt }: { prompt: string }) {
  return (
    <details className={styles.preview}>
      <summary>Compiled prompt</summary>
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

export function PlanPresentation({ plan, previous }: { plan: AgentPlan; previous?: AgentPlan }) {
  const id = useId()
  if (!previous && plan.schemaVersion === 2) return <Text as="p" variant="body-md" className={styles.prose}>{plan.instructions}</Text>

  const values = { name: plan.name, ...asStructured(plan).plan, instructions: plan.instructions }
  const prior = previous && { name: previous.name, ...asStructured(previous).plan, instructions: previous.instructions }
  const labels = { name: 'Name', ...planLabels }
  const formatChanged = previous && previous.schemaVersion !== plan.schemaVersion
  const sections = (Object.keys(labels) as (keyof typeof labels)[]).flatMap(field => {
    const value = values[field]
    const before = prior?.[field]
    const changed = before !== undefined && JSON.stringify(before) !== JSON.stringify(value)
    if (field === 'name' ? !changed : !changed && !hasContent(value)) return []
    return [{ field, label: field === 'instructions' && plan.schemaVersion === 2 ? 'Instructions' : labels[field], value, before, changed }]
  })
  return (
    <div className={styles.presentation}>
      {formatChanged && <p>Plan format changed to {plan.schemaVersion === 3 ? 'structured sections' : 'instructions'}.</p>}
      {previous && !formatChanged && !sections.some(section => section.changed) && <p>No plan changes.</p>}
      {sections.map(({ field, label, value, before, changed }) => (
        <section key={field} className={styles.readSection} aria-labelledby={`${id}-${field}`}>
          <div className={styles.sectionHead}>
            <Text as="h4" variant="body-emphasis-sm" id={`${id}-${field}`}>{label}</Text>
            {changed && before !== undefined && (
              <span className={styles.change}>{!hasContent(before) ? 'Added' : !hasContent(value) ? 'Removed' : 'Changed'}</span>
            )}
          </div>
          {changed && before !== undefined ? (
            <dl className={styles.comparison}>
              <div><dt>Before</dt><dd><SectionContent field={field} value={before} /></dd></div>
              <div><dt>After</dt><dd><SectionContent field={field} value={value} /></dd></div>
            </dl>
          ) : <SectionContent field={field} value={value} />}
        </section>
      ))}
      {plan.schemaVersion === 3 && <CompiledPrompt prompt={compilePlan(plan)} />}
    </div>
  )
}
