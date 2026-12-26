# Orbit updates on iPhone

Pair with Orbit Home, choose **Enable controls** in **Settings → Mobile** on your Mac, then open **Settings → Notifications & Live Activity** on your iPhone. Both switches start off. With compatible builds, approve the expanded access in Mobile settings for eligible session reminder alerts. Leave Orbit open on an awake, reachable Mac. Open Orbit on your iPhone to renew background access after a Mac app restart or 24 hours without a foreground check.

## Smart Notifications

Turn on **Smart Notifications** and allow notifications when iOS asks. The first check sets a quiet baseline. After that, the phone compares each successful check with the last one.

- A new request for input, a stopped session or a completion can trigger an alert. Orbit skips the conversation you're viewing or opening and remembers events across launches.
- An agent that needs input can have its own alert. If it needs review of a managed-agent or session-start proposal, open the conversation on the Mac to review it.
- With expanded access, Orbit can alert you about a reminder the Mac delivered in the past hour for an eligible session. The alert says **A reminder is due** and opens the linked session after you unlock and reconnect if it is still available. The first check stays quiet. Earlier deliveries and reminders for the conversation you’re viewing or opening stay quiet.
- Sessions that finish in the same check share one alert. A single-session alert opens that card after you unlock and reconnect, provided it's still available. A grouped alert returns to Home. Orbit removes resolved requests for input on the next successful check.
- Orbit tracks up to 200 eligible cards, prioritizing active sessions. A timestamped completion or failure can alert you even if a session started and finished between checks. Orbit skips completions and failures older than an hour. When the Mac has no event time, the card must have been present at the previous check within the last hour. A new outstanding request for input can still alert you.
- If notification access is denied, allow it in iPhone Settings. Turning off Smart Notifications clears delivered alerts and alert history.

## Live Activity

Enable **Live Activity** while connected. The Lock Screen and expanded Dynamic Island show counts and the age of the last successful check. Session counts include eligible sessions beyond the alert limit. Compatible builds can also show how many agents need input and how many recent session reminders are available. A clock indicates stale counts after 20 minutes. Open Orbit to refresh. If you dismiss the activity or iOS ends it, toggle Live Activity off and on to start another.

## Background refresh and privacy

Either switch enables background refresh when available. Keep Orbit open on your iPhone until the Updates screen says your iPhone manages background refresh. The Mac prepares that connection separately so you can keep using Home. iOS decides when to run a check. Orbit requests a check no earlier than 15 minutes later. There is no fixed interval or guaranteed alert while the app is closed. Check **Settings → General → Background App Refresh** on the phone if updates only arrive when Orbit is open. Older Mac versions can provide foreground counts but need an update for Smart Notifications and background checks.

The phone generates alerts locally. No push credentials, account or notification server are needed. The Mac gives the phone a separate encrypted connection for summaries only. Its device-only key can be used after the first unlock following a restart. The interactive pairing keeps its existing unlock requirement. Background checks return counts, opaque identifiers, states and timestamps, including eligible reminder deliveries when supported. Session titles, project paths, reminder text and proposal text stay out of the summary and Lock Screen alerts. Opening a session from an alert requires an authenticated foreground connection.

Turn off both switches or forget the Mac to cancel scheduled checks and clear local background access. Disabling controls or revoking access on the Mac stops updates and its summary connection. While controls are off, the Mac answers summary requests with `locked`.

## Verification

1. Start with an outstanding request. Enable notifications, refresh twice and confirm silence. Generate another request, then check that one alert opens the right card after unlock. Repeat while viewing that card and expect silence.
2. Finish two previously seen sessions between checks. Expect one grouped alert and no repeat on reconnect. Confirm the Lock Screen contains no session title, path or message.
3. Enable Live Activity, background the phone and let counts go stale. Confirm the displayed age advances even when the Mac is unreachable. Check a successful refresh updates it. Dismiss the activity and confirm it stays dismissed.
4. Test background refresh separately on a paired iPhone with the phone locked after first unlock. Check for a system-scheduled refresh, then revoke the pairing and verify the old connection stops working. A manually invoked refresh only tests the handler.
5. After the quiet baseline, deliver a synthetic reminder for an eligible session and another for an ineligible session. Check that the eligible alert appears once with generic copy and opens the right session after unlock. Repeat with the session already open and with expanded access off. Verify an older summary and an existing Live Activity still decode after updating.
