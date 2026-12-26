import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Textarea } from '@orbit/design-system'
import { Plus, Trash2 } from 'lucide-react'
import { MAX_PLAN_INPUT, MAX_PLAN_EXAMPLES, type PlanSections, type StructuredPlan } from '../../shared/agentPlan'
import type { PortableBridge } from '../../shared/portableAgents'
import { useAction } from '../state/useAction'
import { CompiledPrompt, PlanPair, planLabels } from './PlanPresentation'
import styles from './Plan.module.css'

function PlanField({ label, value, onChange, rows = 2, autoFocus }: {
  label: string
  value: string
  onChange(value: string): void
  rows?: number
  autoFocus?: boolean
}) {
  return (
    <label className={styles.field}>
      {label}
      <Textarea rows={rows} autoFocus={autoFocus} value={value} onChange={event => onChange(event.target.value)} />
    </label>
  )
}

type PlanRow = { label: string; value: string; onChange(value: string): void }[]

function PlanCollection<T>({ title, item, values, blank, fields, onChange, children, limit = 100 }: {
  limit?: number
  title: string
  item: string
  values: T[]
  blank: T
  fields(value: T, onChange: (value: T) => void, index: number): PlanRow
  onChange(values: T[]): void
  children?: ReactNode
}) {
  const list = useRef<HTMLOListElement>(null)
  const add = useRef<HTMLButtonElement>(null)
  const focusItem = useRef<number>()
  useLayoutEffect(() => {
    const index = focusItem.current
    if (index === undefined) return
    focusItem.current = undefined
    const target = list.current?.children[index]?.querySelector('textarea') ?? add.current
    target?.focus()
  }, [values.length])
  return (
    <details className={styles.collection}>
      <summary>{title}{values.length > 0 && <span className={styles.count}>{values.length}</span>}</summary>
      <div className={styles.collectionBody}>
        <ol ref={list} className={styles.editorList} role="list">
          {values.map((value, index) => {
            const name = `${item} ${index + 1}`
            return (
              <li key={index} className={styles.row}>
                <div className={styles.rowFields}>
                  {fields(value, next => onChange(values.map((entry, i) => i === index ? next : entry)), index).map(field => (
                    <PlanField key={field.label} {...field} />
                  ))}
                </div>
                <Button hierarchy="ghost" size="sm" iconOnly aria-label={`Remove ${name.toLowerCase()}`} startIcon={<Trash2 />}
                  onClick={() => {
                    focusItem.current = Math.min(index, values.length - 2)
                    onChange(values.filter((_, i) => i !== index))
                  }} />
              </li>
            )
          })}
        </ol>
        <Button ref={add} disabled={values.length >= limit} hierarchy="secondary" size="sm" startIcon={<Plus />} onClick={() => {
          focusItem.current = values.length
          onChange([...values, blank])
        }}>Add {item.toLowerCase()}</Button>
        {children}
      </div>
    </details>
  )
}

function ExampleTest({ plan, testPlan, valid, model }: { model: string; plan: StructuredPlan; testPlan: NonNullable<PortableBridge['testPlan']>; valid: boolean }) {
  const disclosure = useId()
  const { busy, error, run } = useAction()
  const [tested, setTested] = useState<{ plan: StructuredPlan; results?: string[] }>()
  const current = tested?.plan === plan ? tested : undefined
  const inputTooLong = plan.plan.examples.some(example => example.input.length > MAX_PLAN_INPUT)
  return (
    <div className={styles.test}>
      <p id={disclosure}>Testing sends the plan’s task instructions and example inputs to your configured housekeeping model ({model}). Review that text for private details before testing. Each response is limited to 4,000 characters.</p>
      {inputTooLong && <p>Use 3,000 characters or fewer per test input.</p>}
      <Button hierarchy="secondary" size="sm" disabled={!valid || busy || inputTooLong} aria-describedby={disclosure} onClick={() => {
        void run(async () => {
          setTested({ plan })
          const results = await testPlan(plan, model)
          if (results.length !== plan.plan.examples.length) throw new Error('Testing returned an incomplete set of responses.')
          setTested({ plan, results })
        })
      }}>Test examples</Button>
      {busy && <p role="status">Testing examples…</p>}
      {current && error && <p role="alert" className={styles.invalid}>{error}</p>}
      {current?.results && <div className={styles.results} aria-label="Example test results" role="region">
        <p role="status">Example testing complete.</p>
        {current.results.map((actual, index) => (
          <section key={index} aria-label={`Example ${index + 1} result`}>
            <strong>Example {index + 1}</strong>
            <PlanPair first="Expected" firstValue={plan.plan.examples[index]!.expected} second="Actual" secondValue={actual || 'No text returned.'} />
          </section>
        ))}
      </div>}
    </div>
  )
}

const textCollections = [
  ['sources', 'Source'], ['steps', 'Step'], ['boundaries', 'Boundary'], ['successCriteria', 'Criterion'],
] as const

export function PlanEditor({ definition, prompt, validation, validationId, update, testPlan, model, template, autoFocus }: {
  template: boolean
  definition: StructuredPlan
  prompt: string
  validation: string | null
  validationId: string
  update(plan: StructuredPlan): void
  model: string | null
  testPlan?: PortableBridge['testPlan']
  autoFocus?: boolean
}) {
  const { plan } = definition
  const [showOriginalFirst] = useState(() => !plan.objective && !!definition.instructions)
  const instructions = <PlanField label={planLabels.instructions} value={definition.instructions} rows={showOriginalFirst ? 9 : 3}
    onChange={instructions => update({ ...definition, instructions })} />
  const setSection = <K extends keyof PlanSections>(field: K, value: PlanSections[K]) =>
    update({ ...definition, plan: { ...plan, [field]: value } })
  const textCollection = ([field, item]: (typeof textCollections)[number]) => (
    <PlanCollection key={field} title={planLabels[field]} item={item} values={plan[field]} blank=""
      fields={(value, onChange, index) => [{ label: `${item} ${index + 1}`, value, onChange }]}
      onChange={values => setSection(field, values)} />
  )
  return (
    <div className={styles.editor}>
      {showOriginalFirst && instructions}
      <PlanField label={planLabels.objective} value={plan.objective} rows={3} autoFocus={autoFocus} onChange={value => setSection('objective', value)} />
      {textCollections.slice(template ? 1 : 0, 2).map(textCollection)}
      <PlanCollection title={planLabels.rules} item="Rule" values={plan.rules} blank={{ when: '', then: '' }}
        fields={(rule, change, i) => [
          { label: `Rule ${i + 1} when`, value: rule.when, onChange: when => change({ ...rule, when }) },
          { label: `Rule ${i + 1} then`, value: rule.then, onChange: then => change({ ...rule, then }) },
        ]} onChange={values => setSection('rules', values)} />
      <PlanCollection title={planLabels.examples} item="Example" limit={MAX_PLAN_EXAMPLES} values={plan.examples} blank={{ input: '', expected: '' }}
        fields={(example, change, i) => [
          { label: `Example ${i + 1} input`, value: example.input, onChange: input => change({ ...example, input }) },
          { label: `Example ${i + 1} expected`, value: example.expected, onChange: expected => change({ ...example, expected }) },
        ]} onChange={values => setSection('examples', values)}>
        {!model && plan.examples.length > 0 && <p>Choose a housekeeping model in Settings to test these examples.</p>}
        {model && testPlan && plan.examples.length > 0 && <ExampleTest key={model} model={model} plan={definition} testPlan={testPlan} valid={!validation} />}
      </PlanCollection>
      <PlanField label={planLabels.output} value={plan.output} onChange={value => setSection('output', value)} />
      {textCollections.slice(2).map(textCollection)}
      {!showOriginalFirst && instructions}
      {validation && <p id={validationId} className={styles.invalid}>{validation}</p>}
      <CompiledPrompt prompt={prompt} />
    </div>
  )
}
