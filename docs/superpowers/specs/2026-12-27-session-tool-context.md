# Smaller session lookups

A status check can repeat several replies the caller has already collected. A request for a few numbered messages can include an entire page of earlier work. Reduce these two sources of repeated text at the Orbit MCP boundary.

## Contract

- Keep every side session in order with its title, model, provider, status, link, pending decision and collected file information. With three or more stored replies, preview up to 240 code points per linked reply and mark cuts. Offer the previous 2,000-code-point previews with `longReplies: true`. Keep the previous limit for smaller lists and sessions without a link. A wait still delivers the whole reply, including findings at the end.
- Accept an optional positive integer `limit` for transcript reads. Return at most that many visible messages ending just before `before`, or at the newest message. Keep stable numbering, the earlier-page cursor, the existing page budget and whole messages even when one exceeds the budget. Omission preserves existing paging. Keep latest-answer reads whole.
- Reduce the five handoff tool definitions together, including the new fields. Keep approval, scope, provenance, user intent, launch and wait semantics. No changes to provider history, native tools, settings, routing, review or scheduling. No extra model calls, saved snapshots or access grants.

## Acceptance

1. For eight linked workers with distinct multiline replies around 1,500 characters, cut default list bytes at least 60% against the old previews. A status lookup costs one call. Count one additional wait per requested full answer and compare all eight recovered replies exactly, including the last line. A caller needing the old list can request it directly in one call.
2. For a long synthetic thread, retrieving four adjacent messages must use one call and at least 75% fewer bytes than the original page. Follow cursors back to the beginning and recover every displayed item once. At MCP serialization, count tool summaries formatted outside the requested four-message range. Expect zero. A cold read can still parse earlier provider records to construct the thread. Preserve refusal behavior and untrusted content labels.
3. Compare UTF-8 output bytes, call counts including follow-ups, and local tokenizer counts separately. Include a small unchanged case and the cost of requesting more detail after a preview. Compare serialized MCP definitions with the pre-change versions. These measurements cannot establish changes in provider billing, task quality or elapsed time.

## Synthetic comparison

The fixture uses eight distinct 18-line check reports plus a final finding, and 100 numbered messages of about 900 characters each. Counts cover returned text, the transcript page without its session header, and the five serialized tool definitions. Tokens use the local o200k_base encoding, a comparison proxy. Calls exclude fixture setup. The same wait formatter supplies whole replies in both versions.

| Request | Calls before / after | Bytes before / after | Tokens before / after |
| --- | --- | --- | --- |
| One child | 1 / 1 | 1,719 / 1,719 | 417 / 417 |
| Eight children | 1 / 1 | 13,766 / 3,206 | 3,343 / 840 |
| List and wait for one | 2 / 2 | 15,388 / 4,828 | 3,715 / 1,212 |
| List and wait for all eight | 9 / 9 | 26,742 / 16,182 | 6,319 / 3,816 |
| Long previews requested directly | 1 / 1 | 13,766 / 13,766 | 3,343 / 3,343 |
| Expand after checking status | 1 / 2 | 13,766 / 16,972 | 3,343 / 4,183 |
| Messages 87 through 90 | 1 / 1 | 59,136 / 3,865 | 9,731 / 649 |
| Tool definitions | 1 / 1 | 8,534 / 7,057 | 1,884 / 1,520 |

For a caller that needs every preview, asking for long previews up front avoids the extra call. Wait collects the current turn. Use the session link for an earlier reply. The transcript range uses `before: 91` and `limit: 4`. The older version accepted the upper bound alone.
