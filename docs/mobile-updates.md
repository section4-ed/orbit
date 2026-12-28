# Orbit updates on iPhone

Pair with Orbit Home, choose **Enable controls** in **Settings → Mobile** on your Mac, then open **Settings → Notifications & Live Activity** on your iPhone. Notifications and Live Activity start off. With compatible builds, approve the expanded access in Mobile settings for eligible session reminder alerts. Leave Orbit open on an awake, reachable Mac. Open Orbit on your iPhone to renew background access after a Mac app restart or 24 hours without a foreground check.

## Smart Notifications

Turn on **Smart Notifications** and allow notifications when iOS asks. The first check sets a quiet baseline. While you use Orbit on iPhone, local and push alerts stay quiet across all screens. Orbit still updates Live Activity counts and remembers events seen during a check so they don’t alert you later.

**Show Session Titles** is off by default. Turn it on under Smart Notifications to include saved or generated titles in alerts for finished sessions and requests for input. Grouped completions show up to two titles. Missing titles, older builds and large summaries can give you generic alerts. Orbit never substitutes the first message. Titles can contain sensitive information and appear in Lock Screen previews. A Mac configured for push shares them with Apple when it sends a request for input.

- A new request for input, a stopped session or a completion can trigger an alert. Orbit skips the conversation you're viewing or opening and remembers events across launches.
- An agent that needs input can have its own alert. If it needs review of a managed-agent or session-start proposal, open the conversation on the Mac to review it.
- With expanded access, Orbit can alert you about a reminder the Mac delivered in the past hour for an eligible session. The alert says **A reminder is due** and opens the linked session after you unlock and reconnect if it is still available. The first check stays quiet. Earlier deliveries and reminders for the conversation you’re viewing or opening stay quiet.
- Sessions that finish in the same check share one alert. A single-session alert opens that card after you unlock and reconnect, provided it's still available. A grouped alert returns to Home. Orbit removes resolved requests for input on the next successful check.
- Orbit tracks up to 200 eligible cards, prioritizing active sessions. A timestamped completion or failure can alert you even if a session started and finished between checks. Orbit skips completions and failures older than an hour. When the Mac has no event time, the card must have been present at the previous check within the last hour. A new outstanding request for input can still alert you.
- If notification access is denied, allow it in iPhone Settings. Turning off Smart Notifications clears delivered alerts and alert history.

### Push for requests that need you

With a push-enabled Mac and signed iPhone app, the same Smart Notifications switch lets the Mac send requests for input through Apple Push Notification service (APNs). Keep Orbit open on an awake, connected Mac. The phone can be locked. The Mac sends on a new eligible request, without waiting for iOS to run a background check. Apple can delay or drop a notification. An accepted request does not confirm delivery.

The first check stays quiet. If a check reaches a new request first, the phone handles it locally. Otherwise the phone waits for the Mac's push result and can alert locally on the next check after a send failure. Completions, failures, reminders and Live Activity counts still use local checks. Tap an alert to unlock and reconnect. The Mac checks the card is still available before opening it.

The phone gives its device token to the paired Mac over the authenticated Home connection. Apple receives that token, alert text and opaque identifiers for this opt-in, card and event. The title is included only with Show Session Titles enabled. Orbit does not send the question or transcript. Registration is held in memory. The Mac keeps opaque receipts for accepted pushes until you revoke access to avoid repeating a dismissed alert after restart. Reopen the phone app after restarting Orbit on the Mac or after 24 hours without a foreground check. Turning off Smart Notifications unregisters the phone and requests removal on the Mac even with Live Activity on. An offline phone may be unable to reach the Mac. Disable controls or revoke access on the Mac to stop sends immediately. A request already submitted may still arrive.

#### Configure a Mac as the sender

The default installation uses local checks. Direct push requires a Mac controlled by the app publisher with its own private Apple credential. Never distribute a provider key with either app or share one with other users.

1. Enable Push Notifications on the app's explicit Apple App ID. Use matching profiles and [verify the signed app](../tests/main/mobile/README.md#stage-for-an-archive).
2. Use a topic-specific APNs signing key for the app and environment. Keep it outside the checkout, in an owner-only directory, as a private regular file readable only by its owner. An App Store Connect key cannot send pushes.
3. Start Orbit on the Mac with `ORBIT_APNS_KEY` set to the absolute path of the private key file, `ORBIT_APNS_KEY_ID` set to its Apple key ID, `ORBIT_APNS_TEAM` set to the signing team ID and `ORBIT_APNS_ENV` matching the signed app's `aps-environment`. TestFlight and App Store use `production`. Development builds use `development`. Allow outbound HTTPS to Apple.
4. Open Orbit Home on the paired iPhone with Smart Notifications enabled. Wait for a successful foreground refresh, then lock the phone. Trigger a new request in a different eligible session and check for one alert, correct tap routing and no duplicate after refresh. Repeat with Smart Notifications off and Live Activity on and expect no alert.

## Live Activity

Enable **Live Activity** while connected. The Lock Screen and expanded Dynamic Island show counts and the age of the last successful check. Session counts include eligible sessions beyond the alert limit. Compatible builds can also show how many agents need input and how many recent session reminders are available. A clock indicates stale counts after 20 minutes. Open Orbit to refresh. If you dismiss the activity or iOS ends it, toggle Live Activity off and on to start another.

## Background refresh and privacy

Either switch enables background refresh when available. Keep Orbit open on your iPhone until the Updates screen says your iPhone manages background refresh. The Mac prepares that connection separately so you can keep using Home. iOS decides when to run a check. Orbit requests a check no earlier than 15 minutes later. There is no fixed interval or guaranteed background check while the app is closed. Check **Settings → General → Background App Refresh** on the phone if updates only arrive when Orbit is open. Older Mac versions can provide foreground counts but need an update for Smart Notifications and background checks.

Local checks work without any push credentials or account. The Mac gives the phone a separate encrypted connection for summaries only. Its device-only key can be used after the first unlock following a restart. The interactive pairing keeps its existing unlock requirement. Background checks return counts, opaque identifiers, states and timestamps, including eligible reminder deliveries when supported. With Show Session Titles on, a foreground check also authorizes titles for that phone’s background summaries for up to 24 hours. Turning it off clears delivered alerts and requests removal on the Mac. If the Mac is unreachable, reconnect to apply the change. Project paths, reminder text and proposal text stay out of alerts. Opening a session from an alert requires an authenticated foreground connection.

Turn off Smart Notifications and Live Activity or forget the Mac to cancel scheduled checks and clear local background access. Disabling controls or revoking access on the Mac stops updates and its summary connection. While controls are off, the Mac answers summary requests with `locked`.

## Verification

1. Start with an outstanding request. Enable notifications, refresh twice and confirm silence. Lock the phone and generate another request, then check that one alert opens the right card after unlock. Repeat on Home and while viewing a different session. Expect silence with no replay after leaving the app.
2. With titles off and the phone locked, finish two previously seen sessions between checks. Expect one grouped alert and no repeat on reconnect. Confirm the Lock Screen contains no session title, path or message. Enable titles and repeat with named sessions, one unnamed session and a request for input. Verify names only appear where available and the group still opens Home.
3. Enable Live Activity, background the phone and let counts go stale. Confirm the displayed age advances even when the Mac is unreachable. Check a successful refresh updates it. Dismiss the activity and confirm it stays dismissed.
4. Test background refresh separately on a paired iPhone with the phone locked after first unlock. Check for a system-scheduled refresh, then revoke the pairing and verify the old connection stops working. A manually invoked refresh only tests the handler.
5. After the quiet baseline, deliver a synthetic reminder for an eligible session and another for an ineligible session. Check that the eligible alert appears once with generic copy and opens the right session after unlock. Repeat with the session already open and with expanded access off. Verify an older summary and an existing Live Activity still decode after updating.
