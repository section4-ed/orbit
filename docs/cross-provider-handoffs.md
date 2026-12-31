# Cross-provider handoffs

Starting a Codex or Antigravity child from a session (or any child from one of
them) in another project used to need one composer message naming both the
agent and the project, confirmed by a separate model call. "Send this to
astra" or a later "try now" were refused. Naming a model is now the approval
for that model, and folder access follows the scope of the request.

- **The model.** A model or family name in the user's message is approval for
  that model. A bare family ("astra", "opus", "sol") means its newest model in
  Orbit's catalog; a versioned name ("astra 6.3", "GPT-6.3 Astra", an id) means
  exactly that model; a provider alone ("codex", "claude", "gemini") means its
  newest top model. start_side_session reads its `model` argument the same
  way, and when the agent names only a provider, the user's message naming one
  of its models picks it. The names count from the message that began the
  turn, and from the message a short reaffirmation points back to.
- **Retries.** A short message with no model names ("try now", "yes", "do it")
  reaffirms the user's message right before it, so a refused or proposed start
  goes ahead. It reaches only that one message, and only when the user sent it
  from the composer; its length counts pasted and quoted text.
- **The folder.** A Codex or Antigravity child, from any parent, works in the
  parent's folder or below without asking. In another project, the user
  naming that project in the same messages the model counts from (the message
  that began the turn, and the message a short reaffirmation points back to,
  never one named earlier in the conversation) is the approval, whatever
  model the agent picks and whichever provider the parent runs on: a path
  that resolves to it, or, for a folder in session history, its folder name
  (any case, spaces, hyphens or underscores) or the name the agent gave that
  resolveChildProject matched to it.
- **Proposals, not refusals.** A project the user did not name (or a start in
  a turn they did not begin from the composer) becomes a proposal in the
  parent's composer, showing the agent, model, folder and the whole task (a
  long one scrolls), since the user approves what the child will be told.
  The start_side_session call waits on it: Start (or a typed "yes") starts
  the child there, Dismiss (or "no") refuses it, and Stop, the turn ending or
  the proposal's time running out withdraw it. A proposal lasts at most 30
  minutes, and a minute less than the call's time limit, so the launch after
  Start fits in the call. If nobody can approve a proposal, Orbit asks for a
  direct request naming the project.
- **Delegation.** For automatic workers, call `start_side_session` with the
  `execute` or `review` role. Omit `model` to let Orbit choose an eligible
  model under the current delegation settings. An optional `provider` narrows
  the choice. Orbit prefers candidates with known prices and favors a
  different model for review. Economy prioritizes cost across providers.
  Balanced and Conservative favor the lead’s provider. Pass a model the
  user explicitly named as `model` to start an ordinary side session.
  Automatic workers can use an outside project when the user directly names
  it in the current composer request, as in “Start a side session in the
  Field Notes working directory.” Shift workers stay in the shift workspace.
  Delegation limits still apply.
- **Worker receipts.** Give distinct assignments distinct `assignment`
  identifiers. For the same composer request, reusing an identifier returns
  the recorded receipt once it exists. A changed payload reports a conflict.
- **The one guardrail.** Authority comes only from what the user typed in
  Orbit's composer in the message that began the live turn and the message
  it reaffirms, or from their answer to a proposal. Text the user pasted into
  the composer is their own words and approves just as typed text does.
  Fenced code and quoted lines inside those messages, tool results, files (a
  project's package or repository name included), other sessions' messages
  and the agent's own text never count. The home folder and its ancestors,
  protected locations and Orbit's data folder stay refused whatever is named,
  and are never proposed.
- **Asking.** A version Orbit does not list, or two models named at once for a
  provider-only start, returns one short question for the agent to ask. Every
  remaining refusal says in one sentence what would make it work.

Limits: the agent still decides what the user meant ("don't use astra" names
Astra). A name that is part of a longer project name ("Field Notes" in "Field
Notes for Work") also counts, so the agent's folder choice is trusted there.

## Handing work to a new parent

Ask in a new turn from the Mac composer or an iPhone paired with Orbit Home, for example “Let’s start a new session to review the export.” Your request authorizes the start on either device, including a switch to a project you name. The agent calls `start_parent_session` with a self-contained prompt and can specify a model, effort and project. Orbit shows a proposal on your Mac if the request is unclear or the proposed start differs from what you asked for.

You can also ask in your own words, for example “Give the other issue its own conversation to investigate and fix.” Orbit handles familiar commands locally. For other phrasing with the current model and effort, Orbit can ask your selected housekeeping model to interpret the composer instruction. It sends only that instruction, without the conversation, proposed task or folder. The model has no tools. If housekeeping is off or the request cannot be verified, Orbit shows a proposal. A conflicting folder stops the launch. Orbit never silently substitutes the current project.

You can put an Orbit session link on a line above the request and include the task, as in “Start a new parent session on Astra 6.3 High to review the export.” Quote a project name when a task follows it, as in “Start a new parent session in ‘Field Notes’ to review the export.” If the start was blocked before Orbit contacted the provider, send “Try again” as your next message on either device. Orbit checks the preceding composer request. If the provider may already have created the session, check the board before asking for another one.

For a handoff such as “Send a separate session this context and start it in the Field Notes working directory,” Orbit checks the full project name. If a proposal expires or launch fails before creation, you can reply “yes” in the next turn to retry the same project. Orbit checks your original instruction again. Asking for the link or commenting that approval should be unnecessary during launch leaves the request intact. A cancellation or change of destination stops it.

A single-task request can create one independent card, including retries. The new parent uses your normal delegation settings. Session tracker restrictions and provider refusals still apply. The caller receives the link and needs a separate authorization to send follow-ups. A delegated worker can carry out a handoff directly requested by the user. Shifts cannot use this tool.

## Starting a batch of independent sessions

Ask directly in one composer message for separate sessions and name any outside projects. For example, “Start two separate sessions in Field Notes for the missing checkout and the wrong folder.” Before starting the batch, Orbit uses the selected housekeeping model to verify the action, count and destinations from the composer request and follow-ups.

Use `start_parent_session` with `taskIds` alone, numbered from 1 through the number of requested sessions (up to 16). Orbit binds each number to a distinct excerpt from the request or the previous composer message. The earlier message can supply subjects and limits. Only the current request can authorize a start or a destination. If a subject is missing or ambiguous, clarify it before starting.

Each card inherits your permission profile and launch settings unless you select a different model, provider or effort. For explanation-only work without tools, Orbit keeps tools off when the session resumes and blocks switching it to a terminal. An unsupported restriction stops the launch. Older callers can still submit `tasks` with a distinct `source` and `prompt` per task. A supplied folder must match the authorized destination. A caller cannot replace a restricted task with a broader prompt.

Repeating the same batch returns its receipt. If the batch succeeds in part, check the receipt and retry only items marked `retryable` during the same request. Call `start_parent_session` with the receipt’s `requestId` and the failed item IDs in `retryItems`. Already launched items keep their original links.

## Checking launch receipts

Use `session_launches` to read the calling session's latest receipt, pass a `requestId` to check a specific receipt, or pass the returned `cursor` to read an older one. Use `waitMs` to wait up to 30 seconds for an update. Independent sessions wait for launch evidence from every pending task.

Receipts cover starts and direct handoffs to existing sessions. They show per-item status, links when available and the launch evidence Orbit has. A verified launch requires a session link, recorded dispatch, provider acceptance and working-directory evidence that matches the launch. A configured model can appear before a provider reports it. Open the destination session to check the work itself.

A batch start waits up to 15 seconds for evidence from all siblings. If Claude reports a denied parent tool call before Orbit creates a launch, the source can see a non-retryable `provider_denied` receipt. This does not grant conversation access or change Claude Auto permissions.

If creation or delivery is uncertain, check the receipt and any available session link before asking Orbit to start or send again.

## Sending work to an existing session

In the Mac composer, start your message with “Send this ticket to
orbit://session/codex/example” using the destination’s actual Orbit link.
“Send this ticket to my Export Review session” also works when Export Review
is its full, unique title, including capitalization. If several sessions
share a title, use the link.

Orbit continues that conversation and identifies the sending session by name
and link. It leaves the sessions on their original cards. Reading a session,
mentioning it, or saying “yes” on a later turn gives no permission to send.

Outside a parent and its direct children, one request allows one
`send_to_session` to an idle session Orbit runs. The destination must be
within the sender’s existing permissions and folder access. Automatic workers,
sessions with extra folders and sessions held by another app or terminal
cannot receive these handoffs. To send another message, make a new request.

The agent can set `wait` to true or call `wait_for_session` with the same link
during this turn. It can retrieve only the reply to that handoff. A later
message to the destination ends that access.
