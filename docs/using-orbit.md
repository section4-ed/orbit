# Using Orbit

See the [README](../README.md#install) for installation and the [feature table](provider-support.md) for provider support.

## Start and find work

- First-run setup needs at least one installed Mac provider. Choose a default among Claude Code, Codex via the ChatGPT app, Gemini via Google's Antigravity CLI and [GitHub Copilot CLI](copilot.md). See [Requirements](../README.md#requirements) for installation and sign-in. Choose a model and effort, review how Orbit works, confirm your schedule, then set up navigation and appearance. You can change these later in Settings.
- Choose **Projects** in the Home drawer to [browse saved projects](linked-work.md#browse-projects-on-home), open a session or follow up on a task. The folder shortcut also works when the drawer is folded.
- Open [Plan](plan.md) to work through a meeting day with the same session attention states as Home. Use [**Related work**](linked-work.md) to jump between connected sessions, tasks, meetings and sites. On Home, choose **Tasks** in the **Previous work** drawer to see due and open follow-ups. Use a task’s play button to add it to the Home prompt, then press Return to start a new session. This also works in **Agent backlog** and **Checks**.
- Start from Home with the model and project folder you want. Choose **Scratch** for work without a project folder. To resume a saved session, open its card or find it in Search, then reply in its thread. To change the starting model and effort, open **Settings › Providers › Default model**.
- If cleanup removed a linked checkout at `.claude/worktrees/<name>`, reply in the same conversation. Orbit can recreate the original branch at the same path from the local base when it verifies that the last recorded clean commit was merged. This restores committed files only. If Orbit can’t verify the checkout, restore it at the original path, then use **Send again** for a saved message or reply on the open request.
- With Claude, Codex or Gemini, use **+ › Add folder** or type `@` followed by a folder path to add another project folder. Use `@` to find files across the session's folders. Remove added folders using their prompt-box chips. Copilot uses one folder.
- Type `/` in the composer to see commands and skills available for the selected provider and folder. Follow the menu’s placement rules. [Copilot](copilot.md#interactive-sessions) uses its live CLI command list.
- To attach a copied image, click **Paste image** when the clipboard contains one. Use **+ › Paste last screenshot** to attach the latest macOS screenshot saved to your Desktop.
- Press **⌘K** or click the magnifying glass in the top bar to find sessions, tasks, sites and agents. Click a result heading to search just that category, or start with the search icon on Tasks or Agents. Use the arrow keys and Return to open a result. Search can also show matching excerpts from recorded prompts and replies. Open an excerpt to jump to its message. Press Escape to close search.
- Search from the session panel to find the parent, its side sessions and the subagents listed there. Click the folder name under a session title to find sessions with the same primary folder. Remove the scope with **×** or choose **Search all of Orbit** to keep your query and look everywhere.
- Inside **Related work**, open [Topics](linked-work.md#follow-a-project-from-a-session) to follow a project across sessions or narrow it to a particular area. Choose **Keep separate** to dismiss a mistaken association.
- On a session card, use **⋮** to rename the session or open it in its provider’s app when available. Once the session has a provider ID, the menu also offers **Copy session link** and **Related work**. Hover over the provider mark to see a cost estimate when pricing is available. For Copilot, check the composer for reported usage.
- Use the provider filter above the board to narrow the cards. Pins stay out of Previous work, and a pinned side session opens its own thread from Home.
- In **Settings › General**, choose text or icons independently for the top and left navigation. Drag the right edge of the left sidebar to resize it, or collapse it to icons.

Choose **Appearance** to change colors, text and conversation style. Switch between **Chat** and **Shell**, or turn off message timestamps.

Click **Pins** at the far left or press **⌘P** to open your pins. The badge counts pins that need your attention. Use the arrow keys and Return to open a pin. Drag session pins to reorder them or right-click for session pin actions. To add a site shortcut here, use the pin beside a site in **Sites**. It also appears under **Sites → Pinned**. Right-click the site in Pins to unpin it.

Right-click an assistant response or select part of its text first. **Copy as Markdown** preserves the original Markdown of a full response. **Quote in reply** appends a quotation to your draft. **Add to Tasks** lets you edit a task and due date before pressing Return. Orbit links the task back to the session when a session link is available.

**Send to new session** prepares a separate prompt with the excerpt, a source link when available and instructions to investigate and verify the work. Review the text, provider and project before sending. Cancel returns to your original reply. The new session starts independently.

Choose **Bookmark** to mark the whole response. Open **Pins → Bookmarks** to return to it or remove it. Bookmarks stay on this Mac and leave your pin order and badge alone. **Pins → Drafts** lists unfinished session replies. Search for **drafts** in ⌘K, type part of an unsent reply, or use **drafts: invoice** to narrow the list. Selecting a draft opens the session for editing.

Scroll in a conversation to reveal **Go to beginning**, **Previous prompt** and **Go to last response**. The controls disappear when you stop scrolling.

The breadcrumb shows your path from Home or a shift brief to the session you’re reading. Click any earlier name to return there. A Linear badge before a session name shows the same status as its card. Click it to open the issue or choose from multiple issues. The panel on the right lets you search and switch between side sessions and inspect Claude and Codex subagents. Subagent conversations are read-only. Click the parent session in the breadcrumb to return to your draft. On wide windows, the button at the top right cycles through the standard width, a wider view and the collapsed icon strip. Narrow windows skip the wider view. When you collapse the panel, the parent session’s status icon stays first, followed by its side sessions. Hover over an icon or focus it with Tab to see the task and its status. Click it or press Return to switch without expanding the panel.

Use the folder button on the right to create or join an [Orbit project](linked-work.md#follow-a-project-from-a-session). You can also ask in a top-level Mac session. Orbit saves local links without an extra confirmation. Switch between **Sessions**, **Tickets** and **Context** without leaving the draft. Expand the attention count to find requests and failures. Select a session in Sessions or Tickets to open it in the main conversation. Drag the left edge to resize the drawer. Link an existing Linear project to browse tickets, open associated sessions or start a new session from an unlinked ticket. The draft is yours to review before sending.

Collapse **Working**, **Idle**, **Needs you** or **Finished** independently to make room for tickets. Counts and session search stay available. Project tickets use the project’s verified Codex or Claude connection, including when you work in Gemini or Copilot.

The right panel shows the parent’s saved project and other sessions working on it. You can switch when there are multiple saved projects. Explore inferred topics in **Related work**. Use the child count under each parent to expand or collapse its sessions independently. Search includes loaded families even when folded.

**Sites & artifacts** lists published pages and site links shared by the assistant in this session and its side sessions. Select a title to open it in your browser. The message button takes you to the first matching reply. When Orbit only knows the publisher, the button opens the source session. See [Related work](linked-work.md#follow-a-project-from-a-session) for coverage.

Use **←** and **→** beside Pins to go back and forward across pages and sessions, including side sessions. The shortcuts are **⌥⌘[** and **⌥⌘]**.

## Find an Orbit feature

Press **⌘K** and describe the outcome you want, such as “weekly checks” or “previous reports”. Choose a result under **Capabilities** to open the relevant view. Try “run a shift” to inspect the queue or “Shifts & schedule” to change the schedule. “Pair iPhone” opens Mobile settings. In a session with a project folder, “open a terminal” focuses the Terminal button. Press it to start a shell. In **Settings › Providers**, use **Find a feature** to check support for a provider. In **Settings › Plugins**, search by purpose, such as “link issues”, then open the plugin to review its access.

You can also ask a session how to do something in Orbit. A listed tool can still require approval. **Unverified** means Orbit cannot confirm access from the information it already has. If an older session is missing a new tool, reconnect or relaunch the session to refresh its tool list.

For a briefing without a personal agent, open **Agents → Templates → Personal briefing**. Enter the sources and time window you approve, edit the instructions and choose **Install as draft**. Choose a provider, test the draft and run it on demand or set a schedule. The template asks for up to three decisions or commitments, with evidence and any gaps in coverage. It grants no access to your Orbit history. Supply specific session links or notes the chosen provider can read.

In **Agents**, switch between **Overview**, **Templates** and **ROI**. Open an agent, then select **Agents** next to the navigation arrows to return to the same tab and filters. The main Agents icon returns to Overview.

For the end of your day, choose **Agents → Templates → End-of-day wrap-up**. Specify the workday, time zone and approved sources. Review what is unfinished, what needs attention today and what can wait or be handed off overnight. To customize a managed briefing, ask your provider in an Orbit session to propose a revision and review the proposed changes before applying them.

To import an agent, paste its exported JSON by itself into the Agents composer and press Enter. Review the definition locally and choose **Save draft** to keep it. This does not start an interview or enable a schedule.

For a recurring report, see [Agent templates](agents-portfolio.md#agent-templates) for choosing a starting point, setting its scope and reviewing the schedule before approval.

To compare reports, keep the same managed conversation. The first check, or a check after detaching or changing the model or project folder, may have no previous report. Start with a dated baseline when the earlier evidence is missing.

## Connect an iPhone

Install [Orbit for iPhone from the App Store](https://apps.apple.com/us/app/orbit-ai-workspace/id6849366180) on iOS 17 or later and update Orbit on your Apple silicon Mac running macOS 26 or later. Keep your Mac awake, connected to the network and running Orbit while you use the companion. Pairing works without an Orbit account.

1. On your Mac, open **Settings → Mobile → Pair iPhone**. Review the access and choose **Show QR code**.
2. On your iPhone, open Orbit and tap **Scan QR code**. Scan the code displayed on your Mac.
3. Enter the six digits shown on your iPhone on the Mac and choose **Allow access**. Unlock Orbit on your iPhone to open Home.

Home shows eligible single-folder Auto sessions started in Orbit with Claude, Codex and Gemini. Open a card to read, listen to or reply to a conversation. To start a session, choose an eligible project or Scratch. You can also share a single eligible Claude session from **Orbit for iPhone** in the Mac menu bar.

With compatible builds on both devices, choose **Settings → Mobile → Enable controls** on the Mac and review the requested access. For an existing pairing, choose **Enable Work** or **Enable Today and Copilot** if offered. The pairing carries over and the additional access requires your approval. **Disable controls** returns the pairing to standard access.

To [review agent plan revisions](mobile-controls.md) on an existing pairing, choose **Enable plan reviews** if offered. In the iPhone conversation, compare the plans and check the schedule. Tap **Save plan** or **Dismiss** and authenticate.

For draft sync, choose **Enable reply drafts** if offered under **Settings → Mobile**. With controls enabled, type a reply in an eligible session and open the same session on your other device to continue. Orbit saves unsent text on your Mac when you pause and while you type. Attachments stay on the original device. [Resume a session reply on another device](../tests/main/mobile/README.md#resume-a-session-reply-on-another-device)

With that additional access, eligible [GitHub Copilot sessions](copilot.md#use-copilot-from-iphone) can appear in Home. Copilot uses Manual permissions. **Plan** opens on your day and a snapshot of Home sessions. With calendar access, it shows the schedule saved on your Mac. Tap the checklist for tasks or the bell for reminders. **Session details → Linked** shows available related work. Home, Plan and Agents keep separate drafts. **Agents** has Overview, Templates and ROI. Describe the work you want to hand off to start an agent interview like the one on your Mac. Tap the moon for Shifts. Tap the magnifying glass at the bottom right of any tab to search. The gear at the top right opens Settings. Follow the controls shown on your devices. [iPhone feature guide](../tests/main/mobile/README.md#additional-home-features)

If both versions support finishing sessions and controls are enabled (including **Enable Work** if offered), swipe a Home card left or right to mark just that session done. Tap the checkmark on a card or open **Session details** to mark a session done, include its available side sessions, or reopen it. Running sessions keep working. You can reply directly to a completed session. New activity brings it back to Home and leaves its linked checks done. Reopening it with the checkmark restores the checks that were closed with it.

On builds with automatic reconnect, Orbit tries the saved pairing when you open or return to the app and may ask you to unlock. If it stays offline, check that your Mac is awake and online, then tap **Reconnect**. **Forget Mac** clears the phone’s pairing, local drafts and pending delivery state. See [Reconnect or replace a pairing](../tests/main/mobile/README.md#reconnect-or-replace-a-pairing) before pairing again or retrying an unconfirmed action.

## Share a Codex session with a terminal

Open a running terminal session in Orbit. When the composer says **Shared with your Codex terminal**, you can reply there immediately. **Answer in Codex** opens the same terminal question inside Orbit. If Codex is already working, the composer tells you when your reply will steer that turn.

For a live session started in Orbit, click **Connect in Terminal** at the top of the thread to copy the command. Paste it into your terminal and run it. Keep Orbit open while using that connection. Copy a fresh command after restarting Orbit.

If Orbit cannot verify a shared connection, continue in the original window. Sessions running without the shared Codex server still use the usual handoff after the turn ends and the session has been quiet for two minutes.

## Watch a check or open a local preview

On Home, choose a project folder and type `!` followed by a command. Select **Run** or press Enter. The command runs in the Home terminal without starting an agent session. Scratch requires a folder first. Hide the terminal to keep working, or use **End this terminal** to stop the command. The next Home command replaces the previous output.

Type a command starting with `!` in a session, then choose **Watch**. You can also choose **Watch** on a runnable shell snippet. The command runs in the session folder. Home shows running checks and failures. Passing output folds up. Expand a result to read it or choose **Dismiss** to remove it. A newer result for the same command replaces the previous one on Home.

Enter still runs an ordinary `!` command and includes the output with your next message. Watched results stay local until you choose what to share. **Draft a fix** adds the failed command and the end of its output to your draft. **Copy handoff** lets you paste that request into another session. Review it before sending. Quitting Orbit ends checks and clears their results.

Programs that report activity using OSC 7501 in an Orbit terminal or command can show progress and questions on Home and in the thread. Open the session to respond in the originating program. Reports cannot grant approval.

**Preview** opens a local listening port in your browser. Option-click for HTTPS. Orbit checks the processes behind a session’s commands, terminals and dedicated Claude process. A port can belong to a service without a web page. A detached process or a provider server shared by several sessions may have no preview.

## Approve requests and see alerts

Use **Approve?** on a card in **Needs you** to approve a pending request. Open the thread to review the full request, deny it or answer a question. Outside Orbit, supported tool approvals can appear through the Claude Code and Codex hooks. Codex requires one-time trust in **Codex Settings → Hooks**. Answer Claude questions and plans in the originating app. Gemini and Copilot outside-session approvals stay in their CLI. See the [provider table](provider-support.md).

In Codex sessions and shifts, **Auto** uses Codex's workspace sandbox and automatic review. If Codex still needs your decision, Orbit shows an approval card. Open the thread to see the action details Codex supplies and allow or deny the connector action once. When Codex performs its own automatic review, the thread shows a notice with the outcome and any reason Codex provides. Tool-free housekeeping uses read-only permissions.

The bell lists session alerts, available updates and release notes newest first. The menu bar icon opens waiting sessions and recent alerts while the Orbit window is closed. Orbit posts desktop notifications when a session needs you or an update is ready, subject to your macOS notification settings. Opening a session or marking it done clears its existing alerts.

At the bottom left, an amber triangle beside the session title means **Needs you**. Reminders keep the **Reminder:** label. Click the title to open the conversation or open the bell for details. If several alerts are waiting, click the count to cycle through them. Orbit shows up to 50 at a time and brings back older messages as you clear space. **×** dismisses just that footer message and leaves the alert in the bell. Reading the bell leaves the footer messages in place.

Ask in a conversation, “Remind me Monday to review this.” A date alone means 9 AM in your Mac’s time zone. You can specify a time and zone, such as “Monday at 3 PM in Paris.” Orbit saves that instant on this Mac. Ask in the same conversation to list reminders, move one to another time or cancel it. A reminder can reference an existing task without changing its due date. When you mark the task done, Orbit cancels its pending reminders and clears linked reminders from the bell and footer. Reminders delivered before this update have no saved task link and stay in place.

The reminder appears once in the bell and, if allowed, on your desktop. Click either to open the conversation. If the Mac sleeps or Orbit quits, it catches up on wake or next launch. Delivery runs locally without calling a model.

Orbit checks for provider updates in the background about once a day while the window is visible. It checks public version feeds for installed providers you show, without sending local versions or starting an AI session. An update appears at the bottom left after session alerts. Dismiss it to skip that version. If you update in Terminal, return to Orbit to refresh the notice.

Choose **Update** for a recognized native Claude Code or Antigravity install, or copy the command to run yourself. Orbit checks the installed version again afterward. For supported Homebrew installs and Copilot CLI, copy the suggested command. For bundled Codex, **Open ChatGPT** and check for updates in the app. Orbit skips custom binary overrides, unrecognized installations and versions it cannot verify. To follow announcements separately, install **Provider Watch** from **Agents → Templates**.

Use **Settings → General → Check for updates** to recheck the Mac app manually. Orbit downloads an available release in the background. The manual **Restart to update** button checks for a newer release before installing. You can also ask a session to check for updates, then ask to restart into the staged version when idle and confirm the request in Orbit. Orbit waits for active work to finish and for open terminals in Orbit to exit. Switching back to Orbit while it waits cancels the pending restart. After Orbit reopens, ask which version is running to verify the update.

## Choose how Orbit works

Open **Settings → How Orbit works** to revisit the choices from setup. For a new installation, automatic delegation, sharing delegated work across providers, automatic finish banners and scheduled Night shift starts begin off. Existing preferences carry over. Turning off a desktop alert leaves questions and approvals in Needs you. Direct reminders and requested notifications still work. A finish alert reports the end of an agent turn. If Orbit is closed or housekeeping is unavailable, the reply may still contain a question. Ticket completion requires a separate check of the work.

In a top-level session on the Mac, ask in your own words. For example, “Suggest changes to my tasks, turn off suggested replies and let me know when work finishes.” You can also set work hours, Night shift days and times, and whether new sessions open immediately. Orbit shows the proposed settings for this Mac. Choose **Save preferences** to apply them or **Cancel** to leave them unchanged. If a setting changes during review, ask again with the latest choices. A request to bring outside approvals into Orbit has a separate review for each provider because it changes that provider’s hook file.

For tracked work, try “Close tickets once you’ve verified the work is complete.” **Close once verified** directs the agent to check the work, ship when required, and verify the ticket status after closing. Ending a turn or marking a card done does not itself close a ticket. **Ask first**, **Only when I ask** and **Off** still restrict ticket actions.

## Set ticket permissions

A session uses its provider’s connector to work with Linear and other trackers. Check the account, workspace and required operation in that provider. Orbit can link a recognized ticket to a session card without granting access to the tracker. The optional Linear plugin has its own setup.

On the Mac, a Linear badge identifies an issue the session created. A confirmed Codex creation can show its ID before Linear returns the page. Once Orbit verifies the URL, click the badge to open the issue. Looking up an existing issue can update its status without moving its badge to the session that looked it up.

In **Settings → How Orbit works → Project tickets**, set **External tickets** to **Manage automatically** to allow all sessions to create, update, comment on, complete and delete tickets, and share conversation content with each project’s configured tracker. This also applies if you already had **Manage automatically** selected. **Ticket completion** defaults to **Close once verified** in this mode. You can still choose **Ask before closing** or **Leave open**.

With **Manage automatically**, a session can also edit the Linear project it manages for this work, organize issues, manage milestones and post project updates without asking again. Session restrictions and completion preferences apply to the project too. Creating or deleting an entire project requires separate authorization. If a provider refused only specific issue changes, you can still explicitly request an independent project in that session. Orbit checks for existing matches first. The original issue restrictions remain in effect.

Use **Choose project folder** to set or change a folder’s tracker and destination. A top-level session can also ask you to confirm a missing destination once. If an older destination was saved by path alone, choose **Confirm destination** to verify the folder before automatic access starts. Automatic access applies only to that destination and ends when you switch modes. **Follow project rules** uses saved approvals. Without them, routine actions require approval and sharing conversation content and deletion are denied.

Use the shield beside a session’s title to restrict that session and its children. A replaced folder needs new approval. The provider still checks its own permissions. Project approval cannot clear a provider refusal.

If an update fails, the session should check what changed and keep tracking the rest of the work. For example, if a provider declines an edit to the Linear project record, a session in automatic mode can still post an independent progress update, manage milestones and organize issues when permitted. The refused operation and disclosure stay blocked across resumes and handoffs. Older versions grouped these actions under “project change”. The session must verify the original decision before acting within that group and leave uncertain changes pending. A tracker-wide or unidentified refusal still stops external tracking.

Before closing a group of tickets, the session should show how each one meets its acceptance criteria, including any required release. If a provider declines a Linear completion or edit and Orbit can identify the affected issues, the session can check other issues by UUID with `tracker_permissions`. A refused completion leaves independent edits available. A refused edit still permits a separately authorized status-only completion. An overlapping batch stays blocked for the refused action. For an earlier Codex bulk refusal, check permissions in the original session. Orbit can recover the affected issues when its review notice and tool records match a single failed status change in the local Codex history. The original refusal stays on disk. Missing, conflicting or incomplete evidence leaves the broader restriction in place. A session that cannot read an inherited ticket decision must leave writes pending.

If you or your ticket template ask for a cost before closing a Linear issue, the agent can post the session’s estimated cost through the provider connector when permitted. The estimate includes side sessions and may be partial. Linear’s **Estimate** field is for planning work on the team’s scale.

Orbit no longer uses a Linear API key. Review any permissions previously tied to a native team or account before using the provider connector. If you issued a key solely for the old integration, you can revoke it in Linear.

## Manage plugins

Orbit starts with no plugins. In **Settings → Plugins**, expand a row to see its description, source,
access and any preview. **Official** identifies a source in Orbit’s catalog. **Custom** identifies other
sources. Both require review. Under **Available from Orbit**, choose **Check for release** and review an
available version. To add a plugin directly, choose **Add from GitHub** and paste the URL of one stable GitHub release with an
`orbit-plugin.zip` asset. Choose **Review release** for public downloads or **Review with GitHub CLI** for a
private release you can access. Check the publisher, repository, plugin ID, version, tab and Home action.

Review a plugin’s requested permissions together. Switching between approved features requires no extra prompt.
A plugin can read cards offline or use a connector without seeing your sessions. New access needs a fresh review.
Read-only plugins open in their tab.

On Home, open a session’s **⋮** menu to use a plugin action such as **Link to Linear**. For a grouped
session or side session, expand the group or parent and use the menu on that session’s row. Linked issues
and project labels stay visible on the card.

A basic view gets your theme and the way you opened it. An approved connector can also read session cards,
including titles derived from prompts, commands, folders, costs and ticket information. Expand the read profile
before granting access. **Trust on this Mac** can carry over to updates with unchanged access and policy.
A plugin can propose reference text. Review it and add your instructions before choosing **Send with context**.

Orbit checks installed plugins, including disabled ones, when the window opens and every six hours while
visible. A check due while hidden runs when Orbit returns. **Check for updates** also checks the official
catalog. Public checks use GitHub anonymously. Private installations use the signed-in GitHub CLI.
For an older private install, expand the row after a failed public check and choose **Check with GitHub CLI**
to enable authenticated checks. Orbit can download a candidate ZIP to verify its contents without running it.

A new version appears in the bell, the menu bar and macOS notifications when allowed. Click the notice to
open Plugins, then **Update available** to review it. You decide when to confirm. If a check fails, Orbit
keeps the last known release. To provide a URL yourself, expand the row and use **Update** or
**Update from URL** with a newer release from the same source. **Roll back** returns to a retained version when
available. **Disable** closes the view and keeps data. When removing a plugin with saved links and preferences,
choose whether to retain or erase them across accounts. Conversations stay in Orbit.
See [the plugin guide](plugins.md) for packaging and approval details.

## Manage an agent in another project

From a started Mac session with managed-agent tools, ask to create, update or move an agent for another project. This works with housekeeping off. Name the project or give its folder path if the name is ambiguous. For a proposal, check the full path and settings in **Review request** before confirming. An explicit request can authorize the change directly. Approving a new agent with a schedule turns it on by default. Ask to keep it paused or leave the time blank for manual runs. Moving an agent keeps its schedule and model settings unless you change them. Its next run starts a fresh conversation. The requesting session keeps its original folder permissions and can see run history only in its own project. See [managed agent actions](managed-session-actions.md) for review rules.

If a managed agent request expires or the turn ends before you answer, open the conversation
that made the request and choose **Request again** above the composer. Review the details
and confirm the change there. **Dismiss notice** clears the notice. After a restart or a change
to the agent’s settings, ask the agent for a new proposal.

## Edit a managed agent

In **Agents**, choose **Manage agent** on an agent card. Start with the objective. Expand the sections for sources, ordered steps, when/then rules, examples, boundaries and success criteria. Describe the output you want. **Compiled prompt** shows the reusable instructions sent to the provider. Orbit adds current run context separately. Entering a source grants no access.

Under **Examples**, add an input and expected result. **Test examples** sends the task instructions and inputs to the housekeeping model shown, omitting the example section and its expected answers. Compare the results side by side. This checks sample responses without starting the agent or checking its live connections.

Orbit first puts older instructions in **Additional instructions** locally. A one-time background pass then sends each free-text plan’s instructions to your default provider using its lightweight housekeeping model. This can use your provider allowance. The organizer has no tools and cannot run the agent. It leaves plans with existing sections, imported references, archived agents and the built-in Calendar Agent alone. Housekeeping must be enabled, and your default must support background work.

The provider can rewrite and group requirements for clarity. Orbit checks that every source line is referenced. Compare the rewrite with the original to catch changes in meaning. It saves unconfigured drafts as new revisions, with the originals in **History**. For configured agents, choose **Agents → Manage agent → Review plan**. Compare the sections and compiled prompt, then choose **Use structured plan** or **Keep original**. Until you accept, the existing revision and schedule stay in place. An unapproved draft still needs run approval.

The **Orbit Managed plan upgrade** session records the outcome without including your instructions. If a provider is unavailable or the result fails validation, Orbit leaves that agent unchanged. After a validation failure it requests a compact rewrite on the next launch. Automatic retries stop after two unsuccessful responses. Choose **Retry organization** in **Manage agent** to try that plan again. Previously failed conversions get one new automatic cycle after upgrading. Existing proposals are preserved. An enabled schedule keeps running the original until you accept the replacement. Orbit then switches the same schedule to the new revision, so there is only one scheduled copy. Paused schedules stay paused.

In the agent’s current session, ask “Update your instructions to include only failed builds” to change future runs without a second approval. The agent must already be approved. One-off fixes stay in the conversation. Changes that remove connections still need review.

Renaming an agent keeps its current approval and schedule. Saving new instructions in the editor pauses scheduled runs. Choose **Review revision** on the card, then **Review changes** in the highlighted panel. Check the schedule before choosing **Approve revision**.

Choose **Edit** beside **Run settings** for the project, model or reasoning effort. Select the schedule time to change when the agent runs.

For a new draft, choose the workspace and model, then a schedule. Under **Repeat**, pick a time on selected days, a monthly date or a repeating interval. For example, choose **Every hour**, set **Days** to **Weekdays** and check **Limit to certain hours**. From 9 AM until 5 PM, the last hourly run is at 4 PM. Monthly schedules skip months without the selected date. **Advanced** accepts a five-field cron expression.

For manual runs, choose **Every day** and leave the time blank. **Review changes** shows the settings before you approve them. Approving a new revision or changing the timing turns the schedule on by default. Clear **Enable schedule on approval** to leave it paused. Choose **Run now** for a single run.

Select a recent run to see its details, or **View all** for the available history. Use [run history](agents-portfolio.md#check-a-run) to distinguish dispatch, completion and a verified result.

## Run an agent after another agent

Ask your provider in Orbit, “Run competitive research every weekday morning. Have Briefing wait for the report instead of running at 8 AM. Notify me when Briefing finishes.” Review the draft plans and providers. Approve the research schedule, the report handoff and the Orbit bell notification separately. In the handoff review, check whether the old schedule will pause. Ask Orbit to verify both schedules and the saved connections.

The empty Agents composer cycles through workflow examples every 12 seconds. Hover or focus to
hold one still. With Reduce Motion on, the example stays still. The examples never enter your draft.

Try “Wait for Market Scan and Support Digest each weekday. Brief me when both are ready or
notify me in Orbit if the briefing hasn’t started by 8 AM local time.” Review the sources together
as one group. You can also follow future successful scheduled Night shifts. See
[deadlines and Night shift](automation.md#wait-for-reports-or-a-scheduled-night-shift) for coverage.

You can also ask for follow-ups when a project task, shift or shift item finishes, or an agent fails. Open **Manage triggers** to inspect the history and revoke a connection. After editing a plan, ask to restore each connection you still want and review the new proposal. See [events, actions and subscriptions](automation.md) for the four registries, supported sources and recovery steps.

In **Agents**, open **Manage agent** on the receiving agent, choose **Manage triggers** and switch on a source. Both agents need approved plans in the same project. Future successful source runs share their final answer with the receiving agent’s provider. The private Calendar Agent stays separate. A receiving agent with Slack screening needs its scheduled check. If Slack denies a scheduled read, Orbit pauses that schedule. Check the connection and channel permissions before resuming. Temporary read failures retry on the next scheduled check.

Orbit asks the source to end a successful report with **Run complete.** on a separate line. A missing marker, a marker alone or an interrupted run won’t trigger delivery. Keep any existing schedule you still want. If you used a later schedule only to wait for a report, pause it to avoid a second run.

Check **Trigger history** for pending work or failures. **Claimed** means Orbit recorded a receiving attempt. Check **Recent runs** for its outcome. When the receiving agent is busy, the delivery stays pending and starts once that agent finishes its current turn. Orbit also checks again every five minutes, which covers a turn that you stopped or that failed, an agent that becomes free without finishing a turn and a source whose side sessions are still working. Deliveries waiting for the same agent start one at a time in the order they arrived. One that is still waiting after 24 hours fails and adds a notice to the bell. If delivery is uncertain, inspect the session before running again.

Turn off a source to withdraw pending deliveries. This leaves any prompt already sent in the receiving conversation. Review connections after editing a plan, switching projects, changing the model or detaching a session. Those changes remove the affected connections. A workflow keeps its own.

## Archive a managed agent

Open the agent in **Agents**, choose **More (…) › Archive**, then confirm **Archive agent**. Orbit deletes the schedule and removes the agent from the list. Saved revisions stay on your Mac, and existing conversations stay in Orbit. To stop scheduled runs and keep the agent available, switch off **Schedule**.

## Choose a managed agent’s reasoning effort

Choose **Edit** beside **Run settings** in the agent editor or click the agent count in the session action bar. The count includes agents configured for the project and drafts created in this session. If several agents appear, select the one you want. Pick a model, then choose **Reasoning effort** if the model supports it. **Provider default** leaves the choice to the provider. To use High from the first run, select **High** before approving the settings.

Changing the model or effort starts a new session on the next run. Changing only the run settings preserves an existing pause. Scheduled runs follow the Mac’s local time. If Orbit was closed, it can catch up once later that same day.

## Delegate and finish a session

With Claude, Codex or Gemini, use **Settings › Delegation** to choose a default and allow individual models to lead, execute or review. Copilot supports fresh manual children. Forking is unavailable when either the parent or child uses Copilot. The prompt box's **Delegation** menu lets you override the mode for an eligible session.

| Mode | What the lead is asked to do |
| --- | --- |
| Off | Do the work directly unless you ask it to delegate. |
| Conservative | Keep most work and hand off isolated steps. |
| Balanced | Do the main work and run independent tasks in parallel when that improves quality, saves time or lowers total cost. Ask for a separate review when useful or required. |
| Economy | Give most of the work, including fixes, to a lower-cost worker and verify the result. |

The lead decides when to delegate and can let Orbit choose an eligible model for execution or review. Workers inherit the lead's permissions. If cross-provider delegation is enabled, workers on other providers can receive task prompts and project data. Sharing context and checking results uses tokens, so even Economy can cost more for a small task. The default limits are 10 workers per request, 5 at once and 3 follow-ups per worker. Adjust them in **Settings › Delegation**.

Start a new turn to request a side session in another project. Use a folder name from your session history or give its path if the name is ambiguous. For an automatic worker, directly name the destination, as in “Start a side session in the Field Notes working directory.” On Mac, you can also name the model for an ordinary side session. If Orbit needs approval for that side session, review its proposed model, folder and task in the composer.

To hand off work from a side session, even a delegated worker, send a new message on your Mac or an iPhone paired with Orbit Home, such as “Start a new session on Astra with very high reasoning.” Your request authorizes the start on either device, including a switch to a project you name. You can ask in your own words. For unfamiliar phrasing, Orbit can use your selected housekeeping model to check the instruction. Orbit returns a link to a separate card. The new session receives the handoff prompt, keeps the same permission profile and can lead its own work under your delegation settings. If the proposed start differs from your request or the request is unclear, review the model, folder and task on your Mac, then choose **Start** or **Dismiss**.

For several independent tasks, ask in one message for separate sessions and name any outside projects. Each launched task gets its own card and task prompt. You can refer to tasks from the previous composer message. Sessions launched without tools stay tool-free when resumed. If a start is uncertain, ask your session to check its launch receipt and share the links it has. A partial batch can retry confirmed failures from the same request. See [batch handoffs](cross-provider-handoffs.md#starting-a-batch-of-independent-sessions) and [launch receipts](cross-provider-handoffs.md#checking-launch-receipts).

For a standalone site, document or analysis, the agent can start a **Scratch** side session on any provider. Orbit copies selected files from the starting folder into a fresh workspace and returns a copy of the files in `output/` when the agent collects the reply. Revisions can use the same workspace. Earlier copies stay available. Once a collected session has been marked done and inactive for 90 days, Orbit can remove its working folder. Project work still defaults to the starting folder.

On Mac, **Running in background** in the right panel lists the current session’s active jobs, with elapsed time when the start is known. It includes Claude and Codex subagents, Claude background commands, loops and workflows, and background terminals reported by the Codex server connected to Orbit. Interactive side sessions keep their own status groups. Select an agent or workflow to open its transcript when available. Jobs disappear when they finish. You can still find completed subagent conversations under **Finished**. Task steps stay above the reply box.

Home and Plan show one card for a parent and its side sessions. If any of them needs a reply, the card moves to **Needs You**. Otherwise, it stays in **Working** while any of them is running. In Plan, **Pinned** also lets you open a side session you pinned directly.

Ask an agent to “flag anything that needs me and keep working on the rest.” With session tools connected, it can flag its own session or a direct side session. **Blocked** in **Needs you** opens the conversation with the reason, the action you need to take and an optional ticket reference. Approvals and questions take priority. Ordinary conversation messages and restarts leave these requests open.

On Mac, open a request in **Needs you** and check the destination shown on its card.

- Choose **Reply**, type your answer, then press Enter or click **Send reply**. Your answer goes to that conversation with the specific request. Your regular composer draft stays separate.
- **Resolve and resume** tells the session you handled a prerequisite and asks it to verify and continue. Use this after signing in, for example.
- **Dismiss** removes just that request silently.

You can draft a reply while the session works. Send it after the turn finishes and any approvals or questions are handled. If a send fails before dispatch, retry on the card. If delivery is uncertain, check the conversation before dismissing. None of these actions approves a provider prompt or changes a ticket.

With session tools, an agent can check the latest 32 blocker records with `read_session` and `part=blockers`. Use an exact session link. History shows that session’s own requests to its agent, and shows other agents only requests they raised there. Messages sent to the conversation follow normal transcript access rules. A response records what you chose. The agent still needs to verify the result.

On the parent card, click the stack count to see all side sessions. Click the spinning count to see working sessions or the green dot count to see recent sessions with new output. **Review** opens the side session that needs you. When several side sessions need you, the warning count opens their list.

Side sessions stay under their parent card and have their own done checks. Use the parent's check and choose **Mark all done** to finish the parent and its side sessions together. If the parent is already done, click its check again to finish any remaining side sessions. Marking a session done leaves a running turn working.

## Organize tasks and run a shift

**Tasks** opens with a daily summary based on your saved work. Type on the page to capture a task, optionally pick a due date, then press Enter. Choose **Tell Tasks** to ask the Tasks session for help or **New session** to start separate work. Switching between these inputs keeps their drafts separate.

Your own to-dos appear in the main Tasks list. Work an agent can take waits in **Agent backlog**, and follow-up checks appear in **Checks**, grouped by session. Use a task's play button to draft its prompt without leaving Tasks. Drag one task onto another to group related work, then screen and send the ready tasks to start sessions for them.

After upgrading, look for an optional one-time cleanup review on **Home** and **Tasks** if you have eligible open tasks that Orbit generated before the upgrade. The review runs on your Mac without calling a dot or an AI provider. Choose **Keep all** to skip the review permanently, cancel to come back later, or check **Keep** beside any task you want to save. **Dismiss** applies to unchecked tasks across all pages. Choose **Undo** on the left side of the footer to restore dismissed tasks that haven’t changed since. Hover over the message or move keyboard focus to it to reveal **×**. Closing the message keeps the tasks dismissed and ends Undo.

The review excludes tasks you added, accepted or sent, tasks added or edited after the upgrade, and tasks with pending reminders. Orbit dismisses tasks only when you choose to and continues generating future tasks as before.

With a connected ChatGPT dot, open **Tasks** and choose **Brief me with …**. The button shows your dot’s name. Select up to six items from the 50 most recent eligible top-level sessions and open personal tasks you added yourself. Side sessions and sessions started by managed agents are excluded. **Preview** shows the exact message with source links. It includes session titles and status, the latest user and assistant excerpts when available, and task titles and dates for the items you selected. Choose **Send** to deliver it to your dot’s existing conversation.

A preview expires after five minutes. If the message or destination changes, preview again. If Orbit can’t confirm delivery, open the thread to check the original attempt before retrying.

This briefing works independently of the update batches in **Settings › Experimental**. Generated backlog items and the dot’s own work are excluded. Orbit takes no automatic actions.

Use **Add to a shift** from a prompt box to queue work for Night shift with Claude, Codex or Gemini. Pick a project folder. In **Shifts**, queue tasks, organize them into groups and start a group by hand. Scheduled Night shift starts are opt-in. Enable them in setup or choose days and time in **Settings › Shifts & schedule**. The Mac must be awake and Orbit must be running. Its window can be closed.

Night shift uses your default model unless you choose one for the shift or the individual task. Each task gets its own conversation. Shifts use **Settings › Delegation** when work starts. An explicit delegation choice in the prompt box or source session travels with the queued task. The selected model needs the **Lead** role to delegate.

If a check fails, Orbit gives the lead one repair turn. The lead asks the original **Execute** worker to fix its work if it’s still eligible and has a follow-up left. Otherwise the lead handles the fix. **Review** workers check the result. The original worker limits still apply.

- **ChatGPT** tasks, including those using Astra, automatically share one local connection to Codex.
- **Claude Code** keeps a separate process running for each active task. After 10 minutes of inactivity, Orbit can stop the process and resume the conversation on your next message.

If the checkout has a current Git commit, each task runs in a separate worktree on its own local branch. In a non-Git folder or a repository with no commit yet, the task edits the chosen folder directly. Other Git errors stop the task start.

Open the shift's morning brief to see requests that need you, failed checks and completed work. Starting a week after the shift finishes, Orbit can remove idle worktrees and check logs. Before removing a worktree, Orbit commits changes to tracked files and adds new files that Git doesn't ignore. It keeps the branch while it holds the only copy of the work.

## Read usage, charges and active hours

The usage meter shows provider-reported account quota and resets when available. An account-wide allowance can include activity outside Orbit. Session usage describes the conversation. API-priced session costs are estimates, and [Copilot](copilot.md#usage) shows only the tokens and native charges the CLI reports. For Codex on OpenRouter, **Settings › Providers** shows actual spend for your OpenRouter key. The agent-hours ratio measures active time against your work schedule.

### Read the agent hours ratio

**Agent-to-human ratio = total active agent hours ÷ scheduled human hours for the same period.** An agent hour is one distinct session working for one hour. Human hours represent scheduled capacity. The ratio measures parallel activity and does not measure time saved or productivity.

Count each active session separately, including parents, side sessions and nested sessions. Merge overlapping records of the same session and count a copied turn only once. Exclude idle time and recorded waits for approval, a reply or another session. A waiting parent earns no time while its children continue working. Background work attributed to a session can extend its active time without counting the same minute twice.

For example, a parent and two side sessions working throughout one scheduled hour contribute three agent hours and one human hour (3:1). If the parent waits for the last 30 minutes and both children keep working, the same hour contributes 2.5 agent hours (2.5:1).

Split activity at local Monday midnight. Count agent work around the clock, including lunch, nights and weekends. A Monday–Friday schedule from 8 a.m. to 5 p.m. with a one-hour lunch provides 40 human hours. Use elapsed scheduled hours for the current week and the full schedule for the previous week. With no scheduled time yet, leave the ratio unavailable. Divide the totals before rounding.

Orbit uses your current schedule and time zone for both weeks. It deducts up to an hour of lunch after four hours on shifts longer than eight hours. A 9-to-5 shift counts as eight hours. A 9-to-6 shift also counts as eight hours. The weekly total is capped at 40 scheduled hours.

Before your first scheduled hour, Orbit shows a dash and keeps counting agent work. Hover to see the totals. As soon as scheduled time starts accruing, the ratio includes that earlier work.

Confirm your schedule during setup or in **Settings › Shifts & schedule › Work schedule**. If you haven't saved a schedule or have no work days selected, click the calendar icon beside provider usage to set one. Choose **Use this schedule** to accept the suggested hours.

Hover over the ratio or open **Settings › Shifts & schedule** to compare this week so far with the full previous week. Both use your current schedule. The percentage compares the two ratios when both are available, records are complete and last week’s ratio is above zero.

See [OpenRouter setup](../README.md#requirements) for the Auto and Auto Code models.
