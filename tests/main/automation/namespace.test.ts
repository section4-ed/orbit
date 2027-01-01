// @vitest-environment node
import { expect, it, onTestFinished, vi } from 'vitest'
import { automationCatalog, EVENT_ACTIONS, PUBLIC_EVENTS, publicTopic } from '../../../src/shared/automation'
import { privateEvents } from '../../../src/main/automation/privateRegistry'
import { eventBus, listen, route } from '../../../src/main/automation/dispatch'
import { openDb } from '../../../src/main/store/db'

it('keeps stable public facts, host facts and action verbs in disjoint namespaces', () => {
  const topics = Object.keys(PUBLIC_EVENTS)
  const hidden = Object.keys(privateEvents)
  const actions = Object.keys(EVENT_ACTIONS)
  expect(topics.sort()).toEqual([
    'agent.output.ready', 'agent.run.failed', 'project.changed', 'session.attention.required',
    'session.blocker.answered', 'session.blocker.dismissed', 'session.blocker.raised', 'session.blocker.resolved',
    'shift.completed', 'shift.item.completed', 'shift.night.completed', 'task.completed', 'workflow.decision.recorded',
  ])
  expect(hidden.sort()).toEqual(['calendar.snapshot.ready', 'plugin.cards.changed', 'session.turn.completed'])
  expect(actions.sort()).toEqual(['agent.run', 'notification.create'])
  const names = [...topics, ...hidden, ...actions]
  expect(new Set(names).size).toBe(names.length)
  for (const topic of [...topics, ...hidden])
    expect(topic).toMatch(/^[a-z]+(?:\.[a-z]+)?\.(changed|completed|failed|ready|required|raised|answered|resolved|dismissed|recorded)$/)
  for (const topic of hidden) expect(JSON.stringify(automationCatalog)).not.toContain(topic)
})

it('routes every catalog entry only to its declared actions and source kind', () => {
  for (const [topic, entry] of Object.entries(PUBLIC_EVENTS)) {
    const source = entry.sourceKind === 'agent' ? 'example' : entry.sourceKind === 'night' ? 'night:schedule'
      : entry.sourceKind === 'workflow' ? 'workflow:example:approve' : entry.sourceKind + ':example'
    const edge = { topic, source, scope: 'project', sub: 'test' }
    for (const [action, target] of [['agent.run', 'receiver'], ['notification.create', 'bell:receiver']] as const) {
      const resolve = () => route({ ...edge, target })
      if (entry.actions.some(id => id === action)) expect(resolve()).toBe(action)
      else expect(resolve).toThrow()
      expect(() => route({ ...edge, source: 'other:example', target })).toThrow()
      expect(() => route({ ...edge, scope: 'internal', target })).toThrow()
    }
  }
})

it('routes a workflow decision only from a source that names the workflow and one of its two choices', () => {
  const edge = { topic: 'workflow.decision.recorded', scope: 'project', sub: 'test', target: 'receiver' }
  for (const source of ['workflow:example:approve', 'workflow:example:decline']) expect(route({ ...edge, source })).toBe('agent.run')
  for (const source of ['workflow:example', 'workflow:example:defer', 'workflow::approve', 'workflow:example:approve:extra', 'example:approve'])
    expect(() => route({ ...edge, source })).toThrow()
})

it('rejects ad hoc and live-only writes before persistence or wake, even without an audience', () => {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  const wake = vi.fn()
  listen(db, wake)
  const bus = eventBus(db)
  for (const topic of ['agent.run', 'agent.output.*', 'task.done', 'Task.completed', 'task.completed.extra',
    'constructor', '__proto__', ...Object.keys(privateEvents)]) {
    expect(publicTopic(topic)).toBe(false)
    const entry = { scope: 'project', source: 'task:one', topic, id: topic }
    expect(() => bus.publish({ ...entry, resultRef: 'one' })).toThrow()
    expect(() => bus.subscribe({ ...entry, target: 'bell:owner' })).toThrow()
  }
  const task = { id: 'task', topic: 'task.completed', scope: 'project', source: 'task:one', target: 'bell:owner' }
  expect(() => bus.subscribe({ ...task, id: 'internal:session.turn.completed' })).toThrow()
  expect(() => bus.subscribe({ ...task, target: 'unlisted:owner' })).toThrow()
  expect(() => bus.publish({ ...task, source: 'task:one:extra', resultRef: 'one' })).toThrow()
  const live = { scope: 'internal', source: 'plugin.cards.changed', topic: 'plugin.cards.changed', id: 'internal:plugin.cards.changed' }
  expect(() => bus.publish({ ...live, resultRef: 'one' })).toThrow()
  expect(() => bus.subscribe({ ...live, target: 'sessions.changes' })).toThrow()
  expect(() => bus.subscribe({ ...live, topic: 'session.turn.completed', source: 'session.turn.completed', target: 'tasks' })).toThrow()
  expect(bus.subscriptions()).toEqual([])
  expect(db.prepare('SELECT count(*) AS n FROM local_events').get()).toEqual({ n: 0 })
  expect(wake).not.toHaveBeenCalled()
})
