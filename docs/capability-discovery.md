# Session capability discovery

Orbit gives tool-enabled sessions a short discovery cue at initialization. The Orbit registry describes local workflows. Each provider owns its connector tools, tool search, account, authorization and execution. Adding a connector requires no prompt change.

## Using the lookup

Ask the session to look up an Orbit task by purpose. For example, “Find how to compare previous reports.” The model can call `orbit_capabilities` with `{"topic":"compare previous reports"}`. It can also look up a known capability by ID. Ordinary lookups use local state.

For an external action, start with the current provider's tools and deferred tool search. An additional lookup is optional. Use the following forms when you need connector evidence.

| Input | Result |
| --- | --- |
| `{"service":"Example Calendar"}` | Whether the current provider reported a matching label, with any known status |
| `{"service":"Example Calendar","operation":"list_events"}` | Whether that exact bare tool name was observed for that service |
| `{"service":"*","page":1}` | Up to five recognized public service names, with a next page when available |

Only reviewed service labels can appear in a listing. A named lookup can check another service without returning its private name. A response omits account names, identifiers, credentials, descriptions and schemas. A missing match, an incomplete snapshot or a duplicate label cannot establish access. An enabled app can have no usable tools. A callable app may expose only a read tool. Check scope for the actual operation at execution.

A match reports the evidence available to Orbit. `service` covers the app or server only. `tools` means the snapshot includes some operation names. `ambiguous` means more than one label matched and `none` means no match. None of these proves permission. When a match says `unverified`, check this session’s provider tools and search. Use permitted read-only operations to confirm the account and destination. A successful read establishes only that read. Never test access with an extra write.

A response with no matches and a tracker stop instruction takes precedence, including when Orbit cannot verify session ancestry. Respect any applicable earlier refusal even when the current snapshot contains no record of it. Report the specific decision when known. If a prerequisite remains unknown, say what is missing.

## Provider behavior

- Codex uses the active thread's committed app snapshot without forcing a refresh or starting another server. This reports app-level availability. Use its tool search for individual operations.
- Ordinary Claude Code sessions run under a keeper. Orbit uses the latest live initialization report for service labels and status only. Requesting full status would record private server configuration in the keeper journal. Direct processes can also report individual tool names through MCP status.
- Antigravity handles its own tool discovery. Orbit returns unknown where its session protocol supplies no reliable inventory. The discovery cue travels with the system instructions on start, fork and resume when the Orbit server is enabled.

A side session can receive exact requirements such as `requiredCapabilities: ["connector.example_calendar.list_events"]`. Its own provider verifies the requirement when needed. The parent cannot certify the future worker's account. Managed sessions get the same guidance on first dispatch. Neither path launches provider probes for unrelated work.

## Ticket routing

Orbit stores a project’s tracker destination and approved actions. Each session uses its provider’s connector and verifies the account, operation and permissions before acting. Ticket recognition and card links work independently. The optional Linear plugin has separate setup and access checks.

The [Linear operation catalog](../src/shared/linearCapabilities.ts) defines the provider capabilities used for ticket and project work. Each entry has a stable requirement ID, reviewed tool names and a decision category. Add a mapping there and test its exact names, refusal behavior and handoff. Topic search helps find entries. Only a structured operation identifies the action. A status change also needs evidence from the actual arguments.

Use `orbit_capabilities` with an exact ID such as `connector.linear.create_project` or `connector.linear.create_project_update`. The first creates a project. The second posts progress. Service lookup can return the same ID alongside the provider evidence. Either path can report unverified access. Check `tracker_permissions` in the acting session before writing.

Assign each change and its verification to one session. A worker comparing existing projects can declare `connector.linear.read` and return evidence. The lead checks the current destination, user request and provider decisions before creating anything. An explicit independent project request can proceed in the requesting session after a verified issue-only refusal. Delegation never carries that authorization. Keep plugin reads and context proposals under the [plugin contract](plugin-architecture.md).

For routine Linear issue writes, omit the optional `estimate` field entirely from the first request, even if a template or workspace convention calls for it. For planning, use the field only when estimates are enabled and you know the team’s scale. Never guess a value.

When the user or ticket template requests it, an authorized agent can report `session_cost` on a Linear issue. Preserve any partial usage or pricing caveats. Reading the cost does not grant permission to post it.

Orbit sends this guidance in Codex turn context and through the existing MCP tracker instructions and `tracker_permissions` response. New and resumed sessions, including managed checks and delegated work, use the same provider paths.

For replies queued in another Codex app or terminal, Orbit leaves saved grants out of the queue. The holder must check current tracker permissions at execution and leave writes and disclosures undone when it cannot read them. Immediate replies use the current settings.

A missing setup, a permission prompt and a provider refusal are separate conditions. A genuine refusal stops the operation, including through a child or handoff. Do not retry elsewhere. For structured tracker denials that Orbit can identify, it retains each reviewed operation category across resumes and handoffs. Check `tracker_permissions` for independent issue work and management of the assigned Linear project at the verified destination. Never repeat the declined effect or disclosure in another operation. Older versions saved at most one refusal per session. Older “project change” records group edits, milestones and progress updates together. Discovery withholds matching tools and reports the scope as unverified unless a more specific refusal blocks the operation. Verify the original decision before proceeding with a distinct action under current permissions. For inherited decisions an explicit permissions check can point to a source session already in read scope. It never reads the transcript. Earlier refusals still apply even when absent from that record. Leave uncertain actions pending. Other legacy records block tracker access. Free-form errors, including connector validation failures, do not reliably identify a permission decision. Sessions must respect explicit refusals directly even when Orbit cannot classify them.

## Verification

Exercise the lookup with synthetic inventories of 10, 100 and 1,000 entries. Check constant Orbit guidance size and zero inventory requests during initialization, listing and ordinary follow-ups. Provider-controlled context size may vary. The live session tool tests use isolated folders and ask for a feature by purpose before any explicit tool-name check.
