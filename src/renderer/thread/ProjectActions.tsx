import { Button, Field, HStack, Input, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from 'react'
import { errorMessage } from '../../shared/errors'
import type { ProjectEdit } from '../../shared/linkedWork'
import { desktopTarget, orbitUrl } from '../../shared/orbitLinks'
import type { OrbitBridge } from '../../shared/types'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { useProjectSearch } from '../links/useProjectSearch'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { useCopy } from '../state/useCopy'
import type { PanelProject } from './useSessionProjects'

type Links = NonNullable<OrbitBridge['links']>
type Mode = 'actions' | 'create' | 'join' | { bind: NonNullable<PanelProject['membership']> }

export function ProjectActions({ bridge, project, target, edit, trigger, close }: {
  bridge: OrbitBridge
  project: PanelProject
  target: NonNullable<PanelProject['target']>
  edit: NonNullable<Links['editProject']>
  trigger: RefObject<HTMLButtonElement>
  close(): void
}) {
  const [mode, setMode] = useState<Mode>('actions')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const membership = project.membership
  const native = membership?.project
  const linearUrl = native?.linearUrl
  const { copied, copy, reset: resetCopy } = useCopy(native?.url ?? '')
  const binding = typeof mode === 'object' ? mode.bind : undefined
  const view = typeof mode === 'object' ? 'bind' : mode
  const title = { actions: 'Projects', create: 'Create project', join: 'Join project', bind: 'Link Linear project' }[view]
  const changeMode = (next: Mode) => {
    setError('')
    resetCopy()
    setMode(next)
  }
  async function run(action: () => Promise<void>, failure: string) {
    if (busy) return
    setError('')
    resetCopy()
    setBusy(true)
    try { await action() } catch (cause) {
      setError(errorMessage(cause, failure) || failure)
    } finally { setBusy(false) }
  }
  const save = (sessionUrl: string, change: ProjectEdit) => void run(async () => {
    const result = await edit(sessionUrl, change)
    if (!mounted.current) return
    if (change.action === 'create' || change.action === 'join') project.choose(result.id)
    close()
  }, 'Could not save project changes.')

  const lookup = bridge.links?.ticketProject
  const ticket = project.ticket
  const suggestion = lookup && ticket ? { ticket, find: (apply: (name: string, url: string) => void) =>
    void run(async () => {
      const result = await lookup(target.url, ticket)
      apply(result.name, result.url)
    }, 'Could not find a linked project.') } : undefined

  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !busy) close() }}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${dialog.confirm}`} data-scrollable
          onCloseAutoFocus={event => {
            event.preventDefault()
            trigger.current?.focus({ preventScroll: true })
          }}>
          <VStack gap="padding-lg">
            <Dialog.Title asChild><Text as="h2" variant="heading-h3">{title}</Text></Dialog.Title>
            <Dialog.Description asChild>
              <Text variant="body-sm" tone="secondary">
                {binding ? binding.project.name : `Current session · ${target.title}`}
              </Text>
            </Dialog.Description>
            {mode === 'actions' && <>
              <HStack gap="gap-md" wrap>
                <Button autoFocus onClick={() => changeMode('create')} disabled={busy}>Create project</Button>
                <Button onClick={() => changeMode('join')} disabled={busy}>Join project</Button>
              </HStack>
              {membership && <VStack as="section" aria-label={membership.project.name} gap="gap-md" align="start">
                <Text variant="body-emphasis-md">{membership.project.name}</Text>
                {membership.url !== target.url && <Text variant="body-sm" tone="secondary">Parent session · {membership.title}</Text>}
                <Button hierarchy="ghost" onClick={() => {
                  setError('')
                  copy()
                }} disabled={busy}>Copy Orbit project link</Button>
                {linearUrl ? <>
                  <Button hierarchy="ghost" onClick={() => void run(async () => {
                    await bridge.openExternal(linearUrl)
                  }, 'Could not open the Linear project.')} disabled={busy}>Open Linear project</Button>
                  <Button hierarchy="ghost" onClick={() => save(membership.url, {
                    action: 'bind', projectUrl: membership.project.url, linearUrl: null,
                  })} disabled={busy}>Unlink Linear project</Button>
                </> : <Button hierarchy="ghost" onClick={() => changeMode({ bind: membership })} disabled={busy}>Link Linear project</Button>}
                <Button hierarchy="ghost" onClick={() => save(membership.url, {
                  action: 'leave', projectUrl: membership.project.url,
                })} disabled={busy}>Leave project for {membership.url === target.url ? 'current session' : 'parent session'}</Button>
              </VStack>}
              <Dialog.Close asChild><Button hierarchy="ghost" disabled={busy}>Close</Button></Dialog.Close>
            </>}
            {mode === 'create' && <ProjectDetails suggestion={suggestion} mode="create" busy={busy} back={() => changeMode('actions')}
              submit={(name, linearUrl) => save(target.url, { action: 'create', name, ...(linearUrl ? { linearUrl } : {}) })} />}
            {mode === 'join' && <JoinProject list={bridge.links?.projectList} busy={busy} back={() => changeMode('actions')}
              submit={projectUrl => save(target.url, { action: 'join', projectUrl })} />}
            {binding && <ProjectDetails suggestion={binding.url === target.url ? suggestion : undefined} mode="bind" busy={busy} back={() => changeMode('actions')}
              submit={(_, linearUrl) => save(binding.url, { action: 'bind', projectUrl: binding.project.url, linearUrl })} />}
            {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
            {copied === 'failed' && <Text variant="body-sm" tone="system-destructive" role="alert">Could not copy the Orbit project link.</Text>}
            {copied === 'yes' && <Text variant="body-sm" role="status">Orbit project link copied.</Text>}
          </VStack>
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}

function FormActions({ back, busy, ready, label }: { back(): void; busy: boolean; ready: boolean; label: string }) {
  return <HStack gap="gap-md" justify="end">
    <Button hierarchy="ghost" onClick={back} disabled={busy}>Back</Button>
    <Button hierarchy="primary" type="submit" disabled={busy || !ready}>{label}</Button>
  </HStack>
}

function ProjectDetails({ mode, busy, back, submit, suggestion }: {
  suggestion?: { ticket: string; find(apply: (name: string, url: string) => void): void }
  mode: 'create' | 'bind'; busy: boolean; back(): void; submit(name: string, linearUrl: string): void
}) {
  const [name, setName] = useState('')
  const [linear, setLinear] = useState('')
  const creating = mode === 'create'
  const ready = !!(creating ? name.trim() : linear.trim())
  function save(event: FormEvent) {
    event.preventDefault()
    if (ready && !busy) submit(name.trim(), linear.trim())
  }
  return <VStack as="form" gap="padding-lg" onSubmit={save}>
    {creating && <Field label="Project name">
      <Input autoFocus required value={name} onChange={event => setName(event.target.value)} disabled={busy} />
    </Field>}
    <Field label={creating ? 'Linear project link (optional)' : 'Linear project link'}>
      <Input autoFocus={!creating} type="url" required={!creating} placeholder="https://linear.app/…"
        value={linear} onChange={event => setLinear(event.target.value)} disabled={busy} />
    </Field>
    {suggestion && !linear && <Button type="button" hierarchy="ghost" disabled={busy} onClick={() =>
      suggestion.find((title, url) => { if (!name.trim()) setName(title); setLinear(url) })
    }>Use project from {suggestion.ticket}</Button>}
    <Text variant="body-xs" tone="secondary">Orbit saves the link on this Mac and reads tickets through this session’s Linear connection.</Text>
    <FormActions back={back} busy={busy} ready={ready} label={creating ? 'Create project' : 'Link Linear project'} />
  </VStack>
}

function JoinProject({ list, busy, back, submit }: {
  list: Links['projectList']; busy: boolean; back(): void; submit(url: string): void
}) {
  const [input, setInput] = useState('')
  const [picked, pick] = useState<string>()
  const query = input.trim()
  const pasted = /^orbit:/i.test(query)
  const target = pasted ? desktopTarget(query) : null
  const url = target?.kind === 'project' ? orbitUrl(target) : picked
  const visible = useDocumentVisible()
  const covered = useCovered()
  const { projects, failed, pending } = useProjectSearch(visible && !covered && !pasted ? list : undefined, query)
  return <VStack as="form" gap="padding-lg" onSubmit={event => {
    event.preventDefault()
    if (url && !busy) submit(url)
  }}>
    <Field label={list ? 'Find a project or paste an Orbit project link' : 'Orbit project link'}>
      <Input autoFocus value={input} disabled={busy} onChange={event => {
        setInput(event.target.value)
        if (event.target.value.trim() !== query) pick(undefined)
      }} />
    </Field>
    {pasted && !url && <Text variant="body-sm" tone="secondary">Enter an Orbit project link.</Text>}
    {pending && <Text variant="body-sm" tone="secondary" role="status">Finding projects…</Text>}
    {projects && <VStack as="section" gap="gap-xs" align="start" aria-label="Matching projects">
      {projects.map(option => <Button key={option.id} title={option.url}
        hierarchy={picked === option.url ? 'secondary' : 'ghost'} aria-pressed={picked === option.url}
        onClick={() => pick(option.url)} disabled={busy}>{option.name}</Button>)}
      {projects.length === 0 && <Text variant="body-sm" role="status" tone="secondary">
        {failed ? 'Could not load projects. You can still paste an Orbit project link.' : 'No matching projects.'}
      </Text>}
    </VStack>}
    <FormActions back={back} busy={busy} ready={!!url} label="Join project" />
  </VStack>
}
