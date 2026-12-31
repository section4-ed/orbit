import { useId, useMemo, type Ref } from 'react'
import { Button, Text } from '@orbit/design-system'
import { ArrowRight, ChevronDown, ChevronUp, Workflow } from 'lucide-react'
import { innovationWorkflow } from '../../shared/innovationWorkflow'
import type { AgentDraft } from '../../shared/portableAgents'
import type { AgentTemplate } from '../../shared/workflowTemplates'
import styles from './AgentTemplates.module.css'

interface Props {
  drafts: AgentDraft[]
  open: boolean
  toggle(): void
  buttonRef?: Ref<HTMLButtonElement>
  choose(template: AgentTemplate, key: string): void
  onWorkflow(name: string, roleNames: string[]): void
}

export function InnovationTemplate({ drafts, open, toggle, buttonRef, choose, onWorkflow }: Props) {
  const { name, summary, roles, decisions, trial } = innovationWorkflow
  const panelId = useId()
  const { byKey, nameCounts } = useMemo(() => {
    const byKey = new Map<string, AgentDraft[]>()
    const nameCounts = new Map<string, number>()
    for (const draft of open ? drafts : []) {
      const { definition, imported, templateKey } = draft
      if (imported || definition.schemaVersion === 1) continue
      nameCounts.set(definition.name, (nameCounts.get(definition.name) ?? 0) + 1)
      if (!templateKey) continue
      const matches = byKey.get(templateKey)
      if (matches) matches.push(draft)
      else byKey.set(templateKey, [draft])
    }
    return { byKey, nameCounts }
  }, [drafts, open])
  return <div className={styles.workflow}>
    <button type="button" className={styles.entry} ref={buttonRef}
      aria-expanded={open} aria-controls={panelId} onClick={toggle}>
      <span className={styles.title}>
        <Workflow size={20} aria-hidden />
        <Text as="span" variant="body-emphasis-md">{name}</Text>
      </span>
      <Text as="span" variant="body-sm" tone="secondary">{summary}</Text>
      <Text as="span" className={styles.action} variant="body-emphasis-sm" tone="inherit">
        {open ? <>Hide workflow <ChevronUp size={15} aria-hidden /></> : <>View workflow <ChevronDown size={15} aria-hidden /></>}
      </Text>
    </button>
    <div id={panelId} hidden={!open}>
      {open && <div className={styles.workflowDetails}>
        <Text variant="body-sm" tone="secondary">
          Set the approved sources and scope for each draft. Agents pass private reports with evidence and gaps to the next reviewed provider.
          Drafting grants no access and starts no runs. External records stay unchanged. Prototype changes stay in an approved isolated folder.
        </Text>
        <ol className={styles.roles} aria-label="Workflow roles in order">
          {roles.map(({ key, template }) => {
            const matches = byKey.get(key) ?? []
            const [match] = matches
            const nameCount = nameCounts.get(template.name) ?? 0
            return <li key={key}>
              <div className={styles.role}>
                <div>
                  <Text as="div" variant="body-emphasis-sm">{template.name}</Text>
                  <Text as="div" variant="body-sm" tone="secondary">{template.summary}</Text>
                  {nameCount > 1 && matches.length <= 1 && <Text as="div" variant="body-sm" tone="system-warning">Ambiguous agent name</Text>}
                  {nameCount === 1 && match?.definition.name !== template.name &&
                    <Text as="div" variant="body-sm" tone="secondary">Role name already in use</Text>}
                </div>
                {matches.length > 1 && <Text as="span" variant="body-sm" tone="system-warning">Ambiguous template matches</Text>}
                {matches.length === 1 && <Text as="span" variant="body-sm" tone="secondary">
                  {match.definition.name === template.name ? 'Agent exists' : `Drafted as ${match.definition.name}`}
                </Text>}
                {!match && <Button hierarchy="secondary" size="sm" aria-label={`Draft agent for ${template.name}`}
                  onClick={() => choose(template, key)}>Draft agent</Button>}
              </div>
            </li>
          })}
        </ol>
        <div className={styles.decision}>
          <Text as="h4" variant="body-emphasis-md">Your decision after review</Text>
          <dl>
            {decisions.map(({ label, description }) => <div key={label}>
              <Text as="dt" variant="body-emphasis-sm">{label}</Text>
              <Text as="dd" variant="body-sm" tone="secondary">{description}</Text>
            </div>)}
          </dl>
          <Text variant="body-sm" tone="secondary">{trial}</Text>
        </div>
        <div className={styles.workflowFooter}>
          <Button hierarchy="primary" size="sm" endIcon={<ArrowRight />}
            onClick={() => onWorkflow(name, roles.map(({ template }) => template.name))}>Continue to workflow setup</Button>
        </div>
      </div>}
    </div>
  </div>
}
