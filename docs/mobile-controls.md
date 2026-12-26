# Control a working session from Orbit Home

Pair with Orbit Home and choose **Settings → Mobile → Enable controls** on the Mac. If you already enabled controls, choose **Enable Work** or **Enable Today and Copilot** if offered and review the additional access. Controls apply to eligible sessions driven by this Mac and to the specific turn or request you reviewed. Standard Home access and the separate single-session Claude pairing support ordinary replies and supported one-time Bash approvals.

- **Change model or effort.** Tap the model above the message field. Choose a model or effort to use from the next message onward, including a waiting follow-up. Changing settings won’t interrupt the running turn. Orbit offers compatible models from the same provider and route, with the session’s existing project and permissions.
- **Queue a follow-up.** Write text or tap **+** to add photos or files while a session is working, then tap the composer send button. Update Orbit on both devices for queued attachments and model selection. Orbit holds one phone follow-up per session in memory and attempts delivery after that turn finishes normally. Stop, a replacement turn, loss of access, or a 30-minute expiry drops the follow-up. A Mac restart also drops anything still waiting. Orbit reports queueing and delivery separately. Use Recover follow-up draft to copy a dropped message, including when its original card has disappeared. A dropped follow-up returns to an empty session draft. If it contains attachments, you can also copy it to an empty Home draft.
- **Send now.** When Orbit can verify an active Codex turn and the Mac has a strict native steer operation, the same composer offers Send now as you type. The provider must confirm the expected turn. This action is text-only and never starts a follow-up turn when the original ends.
- **Stop a turn.** Review the confirmation and authenticate to stop a specific Codex, Gemini or eligible Copilot turn. Orbit checks the turn and permission again at dispatch. Use the Mac for Claude, active Codex goals, and other cases where the phone cannot target a specific turn.
- **Review a permission or question.** The phone shows the exact bounded input for supported approval types and offers Allow once or Deny when the provider can honor that decision. It shows the choices and typed-answer fields supported by a current question. The phone asks for device authentication before sending a decision or answers.

The existing pairing, run ownership, folder and permission checks continue to apply. Orbit verifies the request or turn on the Mac and reserves each operation ID before dispatch. If the connection drops, check the receipt. Orbit keeps an uncertain delivery reserved and asks you to review the Mac before continuing.

- Standard Claude Bash approvals display the command, working folder and any supported optional fields in one review block. Some characters are escaped so you can distinguish them from ordinary text. A newer phone shows **Review on Mac** for old-format approvals from an older Mac. Other standard access remains available.
- Expanded approvals cover Claude Read, Edit and Write, Codex commands and known file changes, Gemini tool requests with a reviewable command for Allow once, and eligible Copilot command requests with complete review details. Supported questions and forms can appear for Claude, Codex and Copilot.
- Use the Mac for unsupported, oversized, simultaneous or secret requests and for managed-agent and session-start proposals. The phone can show that a proposal needs review. Actions that would advance the proposal stay on the Mac.

While a conversation is working, Orbit can show live tool progress when reported or the last recorded tool name. On compatible builds with controls enabled, displaying the latest completed reply at the bottom of the conversation can clear its new-output indicator on the Mac. A Home refresh or a covered conversation leaves that indicator alone.

You can tap Send while the phone is refreshing. Orbit checks the destination and draft again before sending. If either changed, review the draft and send it again. If the Mac is still starting a session or passing a reply to the provider, the phone can check delivery using the same request ID. Wait for confirmation before starting another copy.

## Acceptance

- Start or reply during a refresh. Change the draft, session, foreground state or grant before the write. Verify the new content survives and the old request cannot reach another session.
- Hold the provider acknowledgement. Check delivery over the same connection, then reconnect and check again. Verify a single provider call. Restart the Mac before acknowledgement and check that an uncertain receipt cannot send again.
- Check a queued follow-up on its open thread and from another screen. The open thread may return its own receipt with a refresh. Confirm separate receipt checks still work with older peers and after leaving the thread.

- With the Mac option off, or on a single-session pairing, verify that expanded controls are unavailable and standard replies work. Check the complete Bash review on a compatible Mac with both older and current phones. On an older Mac, verify a current phone directs legacy Bash approvals to the Mac.
- Queue a message in an active session. Verify that it arrives once after normal completion. Repeat with Stop, a replacement turn, disablement and revocation. Archive or move the original card while a follow-up is queued and verify that its authenticated receipt and draft recovery remain available from Home.
- With a supported active Codex turn, send text into the current turn. Replace that turn before the native RPC writes and verify that nothing reaches the new turn. Verify that providers without a strict steer operation offer queueing only.
- Cancel Stop, replace the turn before confirming, then confirm Stop on the current turn. Verify no interrupt for the first two attempts and one interrupt for a repeated operation ID.
- Review a supported approval and a multi-question request on the phone. Check VoiceOver and accessibility text sizes, exact scope, available decisions, and complete answers. Redeliver the same provider request and verify that the older confirmation is refused and late resolution leaves the replacement visible.
- With expanded consent, check an exact Copilot turn and a supported form. Use a synthetic command with invisible characters or extra input fields to check that the review is unambiguous or stays on the Mac. Verify managed and session-start proposals show **Review on Mac**, and that a pending proposal blocks a stale reply or queue action.
- Open a conversation with new output while reading earlier rows, then reach the latest reply. Verify the new-output indicator clears on the Mac only when the current result is displayed, and that an old acknowledgement is refused after a newer turn or an access change.
- Disconnect after dispatching a write. On reconnect, verify receipt lookup and confirm that an unknown outcome is never silently sent again.

## Mac integration

The encrypted pairing stores consent for session controls. Orbit offers steering only when the owning adapter recognizes the exact active thread and turn. The adapter rechecks authorization just before writing. It uses the normal prompt delivery path to suppress the provider echo. Orbit records the message only on a matching acknowledgement and reserves the receipt if delivery is uncertain.
