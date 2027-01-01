# Agents portfolio

Open **Agents → Overview** to check saved agents, provider jobs and their sessions. Switch to
**Workflows** to connect agents, **Templates** to draft them or **ROI** to review the evidence for this week.

## Overview

The org chart puts you above your teams. Choose **New team**, enter a name and select any
unassigned agents to include. You can start with an empty team. Click a team name to rename it.
Use **Add agents** or drag an agent to a team. Collapse a team with its chevron. Select **Needs you**
or **Running** to filter across teams, then select the same filter again to clear it.

Drag a team header onto another team to take its place. Teams in between shift by one spot.
Orbit remembers the order on this Mac and fills each row from left to right as the window changes size.

**Needs you** shows drafts and revisions to review, failed or interrupted attempts, and sessions
waiting for a response. **Running** includes active work and background jobs. Personal assistants
such as the ChatGPT dot stay in **Personal Assistants**. **Ran this week** and **Idle** show recent
and inactive agents. A paused schedule can still have a result or need attention.

When a card says **Revision needs approval**, choose **Review revision** to open the agent editor.
The highlighted **Review changes** button leads to approval. **Latest session** opens the conversation
from the last run, which may already be complete.

The amber count and bell include agents needing attention across all groups and filters. Select
a bell item to show its card. Use the provider and host filters to narrow the view, or the search
icon to find an agent. Use a card’s minus button to remove it from a team or the team’s menu to
dissolve it. Agents outside teams appear by status. You can still drag two cards together to make
a quick group. Quick groups dissolve below two members. Teams created with **New team** stay
until you dissolve them. Moving agents leaves their schedules, folders and triggers unchanged.

Choose **Manage agent** to edit a saved agent. Open **Review draft** for a new draft or
**Review revision** for pending changes. Check the settings before approving. The session count
on a card opens its recent conversations. Its shortcut prefers the session that needs you, then
the active session, then the latest linked session. Provider runs open in their source when linked.
For supported external agents or background jobs, **Migrate to Orbit** drafts an interview for a
paused agent. Check its instructions, project and trigger before approving. Manage the old job in its
source.

## Managed workflows

In **Agents → Workflows**, choose **New workflow**. Order two to eight approved agents in
one folder. Optionally link a project to make the workflow visible in its drawer. Review the
provider and model for each handoff. **Save workflow** connects the agents. Existing schedules
stay in place. **Run now** starts the first agent. Its schedule can also start a run.

Saving creates connections dedicated to the workflow. Each one passes a final report to the next
agent’s provider only within a run of that workflow. A separate run of a later agent stays outside
the chain. Two agents that already have a trigger in the same order cannot join a workflow in that
order until you remove the trigger. Use **Manage triggers** to inspect connections. A workflow’s
connection cannot be revoked on its own. Change the workflow instead.

A workflow follows the approved revision of each agent. Revising or renaming an agent, choosing a
new session for it or changing its model keeps the workflow and its connections, and a handoff
already under way reaches the new revision. A workflow that cannot run says why: an agent is
archived, moved to another project, not approved, paused with its project or screening messages,
or a connection is missing. It runs again once the agent is back, with no need to save it again.

Removing a workflow archives it. Its connections go, including a trigger an earlier workflow took
over, and its name is free for a new workflow. Its decisions are kept. The agents and their
schedules stay in place.

Open **Workflow controls** before saving to restrict starts to **Run now** on this workflow
or to scheduled checks of the first agent. Leave the start condition unchanged to accept any
run of the first agent, including its schedule and its own **Run now**. An optional daily limit
counts admitted starts, including failed attempts, and resets at 00:00 UTC. When the limit is
reached, the workflow stops admitting new runs. The limit does not cap spending or stop the
agent's own schedule or separate connections.

With four or more agents, choose **Run middle agents in parallel**. The first report goes
to each middle agent. The last agent starts once all of them have supplied successful reports
for the same start. Early reports wait up to 24 hours. A missing report leaves the review
incomplete. Use separate working locations if the branches write files.

Under **Templates**, open **Customer feedback → Product innovation** to draft the five roles.
A session can draft the same roles from their templates, and setup matches those drafts too.
Configure and approve each missing agent, then continue to setup and check the matches.
The team menu in Overview filters workflows by participating agents. Team grouping grants no access.

Open a workflow to see its recent attempts. Select a step to open its conversation. Refresh
for updates. If an agent asks a question or ends without its report, the run shows **Waiting**
with **Answer the agent to continue.** It shows **Running** while the agent still has background
work. Reply in that conversation. The run continues once the agent finishes with its final line,
in a reply or by itself when that work ends. The step waits 7 days from its start. After that, or
once another check of that agent reaches the conversation, the run is incomplete and a later finish
does not continue it. A check that stays quiet or is refused while the conversation is busy leaves
the step waiting.
Each agent must allow a final line reading “Run complete.” A strict JSON format prevents that signal.
Orbit tracks the ten most recent starts. Use **Load earlier decisions** for older decisions.
Blockers and queued replies hold a verified decision until they clear.
A final reviewer’s verified answer brings its session to **Needs You**. **Approve** and **Decline**
each record a final decision with an optional note, shown on the run as **Approved** or **Declined**. **Not now** takes the run out of Needs You and
leaves it open in Agents → Workflows, where you can still decide. It records no decision.
After **Approve**, **Add result** saves what happened. The history keeps the local decision times,
earlier notes and the time a result was recorded. These actions stay local and never contact a customer.

An approved agent in the same project can start when you approve or when you decline a run of one
workflow. Ask a session to connect it, or see [Start an agent from a workflow decision](automation.md#start-an-agent-from-a-workflow-decision).
The decision, its note and the reviewer’s brief go to that agent’s provider. If the agent cannot start
within 24 hours, the bell says so. Not now and a later result start nothing. Removing a workflow removes these connections with it.

## Check a run

See [Edit a managed agent](using-orbit.md#edit-a-managed-agent) to approve a schedule or start a single run.

Check **Recent runs** for the outcome. **Handed off** confirms delivery to a session.
**Parent turn completed** confirms the parent finished responding. Open the linked conversation
to verify the result and check any side work. A quiet Slack check can finish without a model run.

Choose **Failed** on the card or in **Recent runs** to inspect the saved error, when available.
A session that reads the agent sees the same saved error on each recent failed attempt.
With Claude, Codex or Gemini as your default provider, **Investigate** starts a separate session
with the default model, Auto permissions and automatic delegation off. It uses the original
project when verified or Scratch with the failure report. Review any proposed repair in the composer. To try again, use **Run now** after the fix.

## Agent templates

Open **Agents → Templates** to browse Orbit Managed agent templates, including any saved Plan copies. Search by name, outcome or suggested source and choose a category to narrow the results. The counts update as you type. Search covers every page. Use the arrows beside the result range to browse 24 templates at a time. From setup, choose **Templates** in the breadcrumb to return to your results or **Agents** to go to Overview.

Choose **Install** to review a template. Once you configure the agent, the card shows **Installed** and **Manage** opens its editor, even if the schedule is paused. Saving a draft alone leaves the card available to install. If several copies are configured, Manage opens the most recently edited one. You can find all copies in **Agents → Overview**.

For hourly calendar sync, open **Calendar Agent** and choose **Enable Calendar Agent**. This reuses Plan’s agent and starts the sync. Editing the template instead lets you install a separate draft.

Try **Decisions waiting on me** for an executive review or **Overnight inbox** to prepare replies in [Plan](plan.md). Select a template to inspect its full instructions, suggested sources and an example of what to verify in the first report. Edit the name and instructions and enter the sources and scope. Describe where to look without pasting credentials or confidential records. The Product, Sales and Executive templates include editable steps, sample inputs and expected outcomes. **Install as draft** saves a separate copy with your scope and opens the new Orbit Managed agent.

In a session, ask for a draft from a template by name and give its sources and scope. Orbit saves the draft beside the composer under your name, and adds any instructions you give to the template’s own. For an Executive, Product or Sales template the session can also replace sections. A workflow role takes one draft, so ask the session to revise it instead of drafting it again. Calendar Agent and saved Plan copies install from Templates only.

Installation grants no access and starts no work. Check which sources your provider can read, choose a project folder and model, and review the saved instructions and Auto permissions before approving the revision. The templates request private reports. Their wording cannot enforce access limits. Leave the time blank for manual runs, or set a time to enable the schedule on approval. Clear **Enable schedule on approval** to keep it paused.

Choose **Provider Watch** under **Productivity** for a private briefing on material changes from AI providers. Edit the providers, products, interests and approved official sources in **Sources and scope**. Install as a draft, then choose manual runs or set your cadence in the existing schedule setup. The first check covers the past seven days unless you specify a date range. Keep the same managed conversation so later checks can compare with the last completed report, carry forward gaps in coverage and skip changes already reported. Each finding links to an official source and describes documented availability. The report leaves out local installation checks and routine update reminders.

Each install has a new identity and revision history. Reopen it from **Agents → Overview** to edit, approve, duplicate, export or archive it. A later release can change the gallery only. To try a revised template, install another copy. File imports remain references.

### Refresh the bundled catalog

The sibling `orbit-agents` library maintains the source templates and their review checklist. From that checkout, run `node catalog.mjs` to generate a candidate. Inspect its complete text and diff before replacing `src/shared/templates.json` in an Orbit worktree. Run `node catalog.mjs /path/to/worktree/src/shared/templates.json` to check equality. Verify the worktree with the normal Orbit checks and exercise the gallery. Only the reviewed JSON ships. Orbit never fetches templates or uses their metadata to configure an agent.

## ROI

Open **Agents → ROI** to inspect estimated API cost, agent hours, time saved and net value for
this week in your work schedule’s time zone. Open **Assumptions** to set your hourly rate and minutes
saved per useful outcome after review time. Select an agent to see its evidence. Mark a completed result **Useful** after checking it.

Orbit estimates net value from confirmed useful outcomes and your assumptions, then subtracts
estimated API cost. ROI divides combined net value by combined API cost for the included agents.
The percentage stays blank when cost is zero or unknown. Agent hours measure active work separately.
Partial weekly history or missing cost attribution excludes an agent from the calculation. A full
recent history window within the week can still miss earlier runs. Provider and cloud activity stays
visible outside the estimate.
