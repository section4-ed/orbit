import type { DatabaseSync } from 'node:sqlite'
import { USER_EVENTS, USER_MESSAGE } from './runs'
import { stmt } from './sqlite'

export const WORKFLOW_WAITING = `(r.waits_on_you_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM pending_requests p WHERE p.run_id = r.id AND p.state = 'open')
        OR EXISTS (SELECT 1 FROM outbox o WHERE o.kind = 'run' AND o.key = r.id)
        OR EXISTS (SELECT 1 FROM session_blockers b WHERE b.run_id = r.id))`

// Steers and imported history do not start a new turn.
export const promptsAfter = (run: string, after: string) => `FROM ${USER_EVENTS}
        WHERE run_id = ${run} AND seq > ${after} AND ${USER_MESSAGE}
          AND json_extract(payload, '$.historical') IS NULL AND json_extract(payload, '$.steer') IS NULL`
export const nextPrompt = (run: string, after: string) => `SELECT seq ${promptsAfter(run, after)}
        ORDER BY seq LIMIT 1`

// finalAnswerSince's prompt boundary and last-current-final lookup in one read. The matched
// turn must also have a confirmed end in that window, after the answer. A recovered
// transcript can set the attempt's outcome without recording a confirmed turn end.
export function confirmedAnswer(db: DatabaseSync, step: { runId: string; afterSeq: number }): boolean {
  const rows = stmt(db, `WITH bounds AS MATERIALIZED (SELECT ? AS runId, ? AS afterSeq),
    windows AS MATERIALIZED (
      SELECT b.*, coalesce((${nextPrompt('b.runId', 'b.afterSeq')}), 9223372036854775807) AS beforeSeq FROM bounds b
    )
    SELECT json_extract(answer.payload, '$.text') AS text
    FROM windows w
    CROSS JOIN events done ON done.run_id = w.runId AND done.seq = (
      SELECT seq FROM events WHERE run_id = w.runId AND type = 'turn.completed'
        AND seq > w.afterSeq AND seq < w.beforeSeq ORDER BY seq LIMIT 1
    )
    CROSS JOIN events answer ON answer.run_id = w.runId AND answer.seq = (
      SELECT seq FROM events WHERE run_id = w.runId AND type = 'message'
        AND seq > w.afterSeq AND seq < w.beforeSeq AND json_extract(payload, '$.role') = 'assistant'
        AND json_extract(payload, '$.final') = 1 AND json_extract(payload, '$.historical') IS NULL
      ORDER BY seq DESC LIMIT 1
    )
    LEFT JOIN events began ON began.run_id = w.runId AND began.seq = (
      SELECT seq FROM events WHERE run_id = w.runId AND type = 'turn.started'
        AND seq > w.afterSeq AND seq < done.seq ORDER BY seq LIMIT 1
    )
    WHERE answer.seq < done.seq AND json_extract(answer.payload, '$.recovered') IS NULL
      AND (began.seq IS NULL OR (began.seq < answer.seq AND coalesce(
        json_extract(began.payload, '$.turnId') = json_extract(done.payload, '$.turnId'), 1)))
      AND json_extract(done.payload, '$.historical') IS NULL
      AND json_extract(done.payload, '$.interrupted') IS NOT 1 AND json_extract(done.payload, '$.unconfirmed') IS NOT 1
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = w.runId AND type IN ('run.failed', 'delivery.uncertain')
        AND seq > w.afterSeq AND seq < w.beforeSeq)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = w.runId AND type = 'turn.completed'
        AND seq > done.seq AND seq < w.beforeSeq)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = w.runId AND type = 'turn.started'
        AND seq > done.seq AND seq < w.beforeSeq)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = w.runId AND type = 'turn.started'
        AND seq > began.seq AND seq < done.seq)`)
    .all(step.runId, step.afterSeq) as { text: unknown }[]
  return rows.some(({ text }) => typeof text === 'string' && !!text.trim())
}
