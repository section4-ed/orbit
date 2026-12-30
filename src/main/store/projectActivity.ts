import type { DatabaseSync } from 'node:sqlite'
import type { ProjectActivityPage } from '../../shared/linkedWork'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import { panelMembers } from './nativeProjects'
import { stmt } from './sqlite'

// Match the two Managed by relations in workRelations, without loading unrelated tasks, sites or workers.
// Starting at the visible session keys keeps every join on an indexed path.
export function projectActivity(db: DatabaseSync, member: string, id: string, offset: number): ProjectActivityPage {
  const page = panelMembers(db, member, id, offset)
  if (!page) throw new Error('Project membership changed.')
  const urls = offset ? page.urls : [member, ...page.urls]
  const sessions = JSON.stringify(urls.map(url => ({ url, ...parseOrbitUrl(url) })))
  const owners = stmt(db, `WITH members AS MATERIALIZED (
      SELECT r.id, json_extract(s.value, '$.url') AS session
      FROM json_each(?) s CROSS JOIN runs r ON r.provider = json_extract(s.value, '$.provider')
        AND r.native_ref = json_extract(s.value, '$.ref')
    )
    SELECT m.agent_id AS agent, r.session FROM members r CROSS JOIN managed_runs m
      ON json_extract(m.binding, '$.runId') = +r.id
    UNION
    SELECT a.agent_id, r.session FROM members r CROSS JOIN managed_attempts a
      ON a.run_id = r.id AND a.after_seq IS NOT NULL`).all(sessions) as ProjectActivityPage['owners']

  // A saved trigger alone is insufficient. Both attempts, the published report and the
  // receiving claim must agree on the agent, event, and the original folder identity.
  const deliveries = owners.length ? stmt(db, `WITH visible AS MATERIALIZED (
      SELECT a.id, a.agent_id, a.folder_id, a.folder, a.trigger, a.outcome
      FROM json_each(?) s CROSS JOIN runs r ON r.provider = json_extract(s.value, '$.provider')
        AND r.native_ref = json_extract(s.value, '$.ref')
      CROSS JOIN managed_attempts a ON a.run_id = r.id AND a.after_seq IS NOT NULL AND a.folder = r.folder
    )
    SELECT DISTINCT a.agent_id AS source, a.id AS report, b.agent_id AS receiver, b.id AS attempt
    FROM visible a CROSS JOIN local_events e ON e.id = a.id AND e.source = a.agent_id
      AND e.scope = a.folder_id AND e.topic = 'agent.output.ready'
    CROSS JOIN local_event_deliveries d ON d.event = e.id AND d.state = 'claimed'
    JOIN visible b ON b.id = d.attempt AND b.agent_id = d.target AND b.trigger = 'event'
      AND b.folder_id = a.folder_id AND b.folder = a.folder
    WHERE a.outcome = 'completed'`).all(sessions) as ProjectActivityPage['deliveries'] : []
  return { owners, deliveries, next: page.more && page.urls.length ? offset + page.urls.length : null }
}
