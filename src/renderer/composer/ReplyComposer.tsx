import { Button, HStack, Text } from '@orbit/design-system'
import { useEffect, useState } from 'react'
import { REPLY_DRAFT_LIMIT } from '../../shared/thread'
import { findModel } from '../../shared/models'
import { ORBIT_COMMANDS } from '../../shared/commands'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { folderName } from '../board/folders'
import { CONTINUE_TASK, shiftable } from '../shifts/ShiftLinks'
import { useAction } from '../state/useAction'
import { dotDisplayName } from '../../shared/dot'
import { useDot } from '../state/useDot'
import { useModels } from '../state/useModels'
import { CostChip } from '../usage/CostChip'
import { ComposerShell, type ShellProps, type ShellShift } from './ComposerShell'
import { useDraftHolder } from './drafts'
import { useReplyDraftSync } from './replyDraftSync'
import { NO_FOLDERS, useExtraFolders } from './FolderSet'
import { DelegationPicker } from './DelegationPicker'
import { RunSettings } from './RunSettings'
import { pickerModelLabel, PROVIDER_LABEL } from './send'
import type { ComposerMode } from './SessionComposer'
import styles from './SessionComposer.module.css'

type ReplyComposerMode = Extract<ComposerMode, { kind: 'reply' }>

/**
 * A thread view's composer: the session's model and folder are fixed, so they show as words; sends reply. Its extra
 * folders show as chips after them, added from the `+` menu and saved to the session at once (it takes them from its
 * next message).
 */
export function ReplyComposer({ mode, draft, ...shell }: ShellProps & { mode: ReplyComposerMode }) {
  const action = useAction()
  const kept = useDraftHolder(draft)
  const { sync, status } = useReplyDraftSync(kept, mode.session, mode.replyDraftBridge, mode.replyDraftOwner)
  const blocked = status === 'conflict' ? 'Choose which draft to use before sending.'
    : status === 'checking' || status === 'owner-error' ? 'Check the draft for this new session before sending.' : null
  const folders = useReplyFolders(mode, action)
  const { onClear } = mode
  const suggestion = !shell.working && !shell.stopping && !shell.blocked ? mode.contextualReply : null
  // Add to a shift: the box's words (or, empty, CONTINUE_TASK) on the shift model, in the run's folder, linked to it.
  const shift = mode.shift && shiftable(mode.provider) ? mode.shift : undefined
  const shellShift: ShellShift | undefined = shift && {
    ...shift,
    item: (text) => ({ task: text.trim() || CONTINUE_TASK, folder: shift.folder, model: null, effort: null, sourceRunId: shift.sourceRunId }),
  }
  return (
    <ComposerShell
      {...shell}
      blocked={shell.blocked ?? blocked}
      draft={kept}
      action={action}
      lead={sync && status && status !== 'checking' && (
        <HStack gap="gap-sm" align="center" className={styles.line}>
          <Text variant="body-sm" tone="secondary" role="status">
            {status === 'conflict' ? 'The saved reply draft changed.' : status === 'error' || status === 'owner-error'
              ? 'Could not sync the reply draft.' : `Drafts over ${REPLY_DRAFT_LIMIT.toLocaleString('en-US')} characters stay on this Mac.`}
          </Text>
          {status === 'conflict' && <>
            <Button size="xs" onClick={sync.keepMine}>Keep mine</Button>
            <Button size="xs" hierarchy="ghost" onClick={sync.loadSaved}>Load saved</Button>
          </>}
          {(status === 'error' || status === 'owner-error') && <Button size="xs" onClick={sync.retry}>Retry sync</Button>}
        </HStack>
      )}
      commands={{
        target: mode.session ? { session: mode.session } : null,
        // Main lists the session's extra folders too: a change to them lists the files again at once.
        filesVersion: JSON.stringify(folders.extras),
        orbit: onClear ? [{ command: ORBIT_COMMANDS.clear, run: onClear }] : [],
      }}
      onSend={sync ? (text, images, command) => sync.submit(text, submitted =>
        submitted ? mode.onReply(text, images, command, submitted)
          : command ? mode.onReply(text, images, command) : mode.onReply(text, images)) : mode.onReply}
      onShell={mode.onShell}
      warmShell={mode.warmShell}
      session={mode.session ?? null}
      answer={mode.answer ?? null}
      suggestion={suggestion}
      prompts={mode.prompts}
      folders={folders.menu}
      shift={shellShift}
      pickers={
        <>
          <ReplyFacts mode={mode} />
          {folders.chips}
        </>
      }
      cost={mode.cost && <CostChip {...mode.cost} className={styles.cost} />}
    />
  )
}

/**
 * A reply's extra folders: the session's, as last saved (a save shows the list main kept at once; a new list from the
 * thread replaces it). Editable where the session takes them (`editFolders`, never the dot): the `+` menu's rows then,
 * from the recent folders read once that menu first opens (an outside session gets them once Orbit runs it), and each
 * chip's remove. Main refuses the main folder, or one inside it, when the list is saved.
 */
function useReplyFolders(mode: ReplyComposerMode, action: ReturnType<typeof useAction>) {
  const given = mode.provider === 'copilot' ? NO_FOLDERS : mode.extraFolders ?? NO_FOLDERS
  const [extras, setExtras] = useState(given)
  const givenKey = given.join('\n')
  useEffect(() => setExtras(given), [givenKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const edit = mode.provider !== 'copilot' && PROVIDER_TRAITS[mode.provider].local ? mode.editFolders : undefined
  const controls = useExtraFolders(action, {
    extras,
    main: edit?.runFolder ?? null,
    recent: edit?.recent ?? NO_FOLDERS,
    save: edit && (async (next) => setExtras(await edit.save(next))),
    chooseFolder: edit?.choose,
  })
  return { extras, ...controls }
}

/**
 * A reply's fixed model (or provider, when the model is unknown) and folder, as quiet words. The ChatGPT dot shows by its
 * own name, and has no folder.
 */
function ReplyFacts({ mode }: { mode: ReplyComposerMode }) {
  const dot = mode.provider === 'dot'
  const dotName = dotDisplayName(useDot().status)
  // The model's name follows the catalog: one discovered later shows its name, not its id.
  useModels()
  const model = dot ? dotName : mode.model && (mode.provider === 'copilot' || findModel(mode.model, mode.provider))
    ? pickerModelLabel(mode.model, mode.provider)
    : PROVIDER_LABEL[mode.provider]
  return (
    <>
      {mode.agent ? (
        <RunSettings agent={mode.agent} />
      ) : (
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.fact}>
          {model}
        </Text>
      )}
      {mode.provider === 'copilot' && <Text variant="body-sm" tone="tertiary" as="span" className={styles.fact}>Manual approvals</Text>}
      {mode.provider !== 'copilot' && mode.delegationRunId && mode.model && (
        <DelegationPicker choice={{ model: mode.model, provider: mode.provider }} runId={mode.delegationRunId} />
      )}
      {mode.folder && (
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.fact} title={mode.folder}>
          {folderName(mode.folder)}
        </Text>
      )}
    </>
  )
}
