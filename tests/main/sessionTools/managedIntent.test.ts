import { describe, expect, it } from 'vitest'
import { userAskedFor } from '../../../src/main/sessionTools/managedIntent'
import type { ManagedRequest } from '../../../src/shared/managedRuns'

const ask = (action: ManagedRequest['action'], over: Partial<ManagedRequest> = {}) => ({ action, ...over }) as ManagedRequest

describe('userAskedFor', () => {
  it('takes the user’s words for the action they ask for', () => {
    const cases: [string, ManagedRequest['action']][] = [
      ['Pause the old check.', 'pause'],
      ['turn it off for now', 'pause'],
      ['Turn it on.', 'enable'],
      ['Archive it.', 'archive'],
      ['Set it up for weekdays at 6:30.', 'configure'],
      ['Change its instructions to summarize only failing builds.', 'revise'],
      ['Rename it to Nightly build report.', 'rename'],
      ['Run it now.', 'run_now'],
      ['Start a fresh session for it.', 'detach'],
      ['Looks good, approve it.', 'approve'],
    ]
    for (const [text, action] of cases) expect(userAskedFor([text], ask(action)), text).toBe(true)
  })

  it('accepts direct corrections but leaves discussion and withheld or stale instructions for review', () => {
    const revise = ask('revise')
    for (const text of ['Fix this.', 'Please fix your instructions.', 'Can you change your plan to skip duplicates?', 'For future runs, skip duplicates.'])
      expect(userAskedFor([text], revise), text).toBe(true)
    for (const text of ['What are your instructions?', 'Do not change your prompt.', 'Fix this test.', 'Fix it but ask first.', 'Fix your rules for this run only.', 'Fix your instructions and show me before applying.',
      'Fix this agent’s icon.', 'Fix your instructions for this run.', 'Change your plan but let me review it first.',
      'Update your instructions and ask before saving.', 'Fix your plan, but do not save it.', 'Show me how to fix your plan.', 'No.', 'yes', ''])
      expect(userAskedFor([text, 'Change your plan.'], revise), text).toBe(false)
  })

  it('never takes words that ask for something else', () => {
    expect(userAskedFor(['Summarize the release notes.'], ask('archive'))).toBe(false)
    expect(userAskedFor(['Rename it to Nightly.'], ask('pause'))).toBe(false)
    expect(userAskedFor(['Turn it on.'], ask('archive'))).toBe(false)
    expect(userAskedFor([], ask('pause'))).toBe(false)
  })

  it('applies an action that deletes, resets or starts runs only when the words point it at an agent', () => {
    const named = { draft: { definition: { name: 'Nightly build report' } } } as Partial<ManagedRequest>
    // The verb appears, but about something else: these stay for the user's review.
    expect(userAskedFor(['Remove the debug lines from the report agent’s instructions.'], ask('archive'))).toBe(false)
    expect(userAskedFor(['Delete that line from the readme.'], ask('archive'))).toBe(false)
    expect(userAskedFor(['Set it up to run once a day.'], ask('run_now'))).toBe(false)
    expect(userAskedFor(['Restart the dev server.'], ask('enable'))).toBe(false)
    expect(userAskedFor(['Open a new session in the docs repo.'], ask('detach'))).toBe(false)
    // Pointed at the agent, by a pronoun, what people call one, or its name.
    expect(userAskedFor(['Delete the old check.'], ask('archive'))).toBe(true)
    expect(userAskedFor(['Get rid of this one.'], ask('archive'))).toBe(true)
    expect(userAskedFor(['Archive the nightly build report.'], ask('archive', named))).toBe(true)
    expect(userAskedFor(['Kick off the nightly check now.'], ask('run_now'))).toBe(true)
    expect(userAskedFor(['Turn on the new schedule.'], ask('enable'))).toBe(true)
  })

  it('needs words asking for runs before a configure that enables the schedule, and for the pause a replacement makes', () => {
    expect(userAskedFor(['Move it to the docs project.'], ask('configure', { enable: true }))).toBe(false)
    expect(userAskedFor(['Move it to the docs project.'], ask('configure', { enable: false }))).toBe(true)
    expect(userAskedFor(['Set it up for weekdays at 6:30.'], ask('configure', { enable: true }))).toBe(true)
    const replace = { replace: {} as ManagedRequest['replace'] }
    expect(userAskedFor(['Turn on the new check.'], ask('enable', replace))).toBe(false)
    expect(userAskedFor(['Turn on the new check instead of the old one.'], ask('enable', replace))).toBe(true)
  })

  it('needs words asking for a move before a configure that moves the agent to another project', () => {
    const move = { moveFrom: '/Users/example/projects/old' }
    expect(userAskedFor(['Set it up for weekdays at 6:30.'], ask('configure', move))).toBe(false)
    expect(userAskedFor(['Move it to the docs project.'], ask('configure', move))).toBe(true)
  })

  it('applies an auto-done change only on a plain instruction that names the setting in that direction', () => {
    const on = ask('configure', { autoDone: true })
    const off = ask('configure', { autoDone: false })
    // [what the user typed, applies a request to turn it on, applies a request to turn it off]
    const rows: [string, boolean, boolean][] = [
      ['Turn on auto-done for it.', true, false],
      ['Enable auto done on the release watcher.', true, false],
      ['Mark its successful runs as done automatically.', true, false],
      ['Change its settings so successful runs are marked done automatically.', true, false],
      ['Pause the old check and switch autodone on for this one.', true, false],
      ['For the nightly report, set automatic completion.', true, false],
      ['Set auto-done to on.', true, false],
      ['Set auto-done to true for it.', true, false],
      ['Start marking its runs done.', true, false],
      ['Mark every run as done.', true, false],
      ['I want auto-done for the release watcher.', true, false],
      // "stop" is about the sessions, not the marking.
      ['Enable auto-done so finished sessions stop piling up.', true, false],
      ['Turn on auto-done to get finished sessions off the board.', true, false],
      ['Turn off auto-done for it.', false, true],
      ['Turn auto-done off.', false, true],
      ['Turn off auto-done on the release watcher.', false, true],
      ['Switch off auto-done.', false, true],
      ['Stop marking its runs done.', false, true],
      ['Stop auto-done for it.', false, true],
      ['Disable auto done on the release watcher.', false, true],
      ['Turn on the new schedule and stop marking its runs as done.', false, true],
      // A state after "set" or "want" decides the direction.
      ['Set auto-done to off for it.', false, true],
      ['Set auto-done to false.', false, true],
      ['I want auto-done off for the release watcher.', false, true],
      // A request phrased as a question still asks for it.
      ['Can you turn on auto-done for it?', true, false],
      ['Could you please enable auto-done on the release watcher?', true, false],
      ['Please could you turn off auto-done?', false, true],
      ['Would you stop marking its runs done?', false, true],
      ['Can you set auto-done to off for it', false, true],
    ]
    for (const [text, appliesOn, appliesOff] of rows) {
      expect(userAskedFor([text], on), text + ' on').toBe(appliesOn)
      expect(userAskedFor([text], off), text + ' off').toBe(appliesOff)
    }
  })

  it('leaves an auto-done change for review on a negation, a question, one run, another setting or both directions', () => {
    const review = [
      // Any negation, whichever direction it seems to ask for.
      'Why isn’t auto-done on?', 'Auto-done is not working on the nightly report.', 'I am not sure auto-done is right for this agent.',
      'Don’t forget to turn on auto-done.', 'Don’t turn off auto-done.', 'Never stop marking its runs done.',
      'Don’t mark its runs as done automatically.', 'It should no longer mark successful runs done.',
      // Questions.
      'Should I turn off auto-done for it?', 'Should I turn on auto-done?', 'What happens if I set auto-done?',
      'What does auto-done do?', 'Is auto-done on for the release watcher?', 'Turn on auto-done for it, okay?',
      'Can I turn on auto-done?', 'Can you tell me whether auto-done is off?', 'Could you explain what auto-done is set to on for?',
      'Can you not turn on auto-done?', 'Would it help to turn off auto-done?',
      // One run, session or ticket is not the setting.
      'Mark this run as done.', 'Mark this session done.', 'Mark the ticket as done and turn on the schedule.',
      // Other settings.
      'Set it up for weekdays at 6:30.', 'Change its model and effort settings.', 'Configure it to run daily.', 'Turn it on.', 'Turn it off.',
      'Pause the old check.',
      // Both directions, a retraction, or no direction.
      'Turn on auto-done. Actually, turn off auto-done.', 'Turn off auto-done. Actually, don’t turn off auto-done.',
      'Turn off alerts while you turn auto-done on.', 'Enable auto-done so I can stop marking runs done by hand.',
      'Turn on auto-done. What does auto-done do exactly?', 'I want to know more about auto-done.', 'Auto-done.', '',
    ]
    for (const autoDone of [true, false]) {
      for (const text of review) expect(userAskedFor([text], ask('configure', { autoDone })), text + ' ' + autoDone).toBe(false)
      expect(userAskedFor([], ask('configure', { autoDone }))).toBe(false)
    }
    // A negation about something else in another clause does not take the instruction back.
    expect(userAskedFor(['Turn on auto-done, I don’t want to close each one by hand.'], ask('configure', { autoDone: true }))).toBe(true)
    // A short reaffirmation carries the message before it, in the direction that message asked for.
    expect(userAskedFor(['yes, do it', 'Turn off auto-done for it.'], ask('configure', { autoDone: false }))).toBe(true)
    expect(userAskedFor(['yes, do it', 'Turn off auto-done for it.'], ask('configure', { autoDone: true }))).toBe(false)
    // The other configure gates are unchanged by the new field.
    expect(userAskedFor(['Set it up for weekdays at 6:30.'], ask('configure', { enable: true }))).toBe(true)
    expect(userAskedFor(['Turn on auto-done for it.'], ask('configure', { enable: true }))).toBe(false)
    expect(userAskedFor(['Turn on auto-done for it.'], ask('configure'))).toBe(false)
  })

  it('reads a reaffirmation with the message it points back to', () => {
    // UserWords.asking: newest first, "yes, do it" then the message it reaffirms.
    expect(userAskedFor(['yes, do it', 'Pause the old check.'], ask('pause'))).toBe(true)
    expect(userAskedFor(['yes, do it'], ask('pause'))).toBe(false)
  })
})
