# Private YouTube scheduling

Use the authenticated LotLister connection for the owner channel. Check the exact video ID and time in `youtube_video_get`. Many edits share a title.

## Cancel a booking

Call `youtube_video_cancel_schedule` with the owner’s `connectionId`, `expectedChannelId`, `videoId`, `expectedPublishAt` including an offset, and `cancellationIntent: true`. Only an explicitly authorized cancellation of a future booking is supported. A repeat on a private unscheduled video returns `changed: false`.

The service reads the current revision, updates only the writable status fields with private visibility and no publish time, and reads the video again. Check that the exact video is private with `publishAt: null`. If YouTube still reports a booking or the response is uncertain, inspect the current inventory before any follow-up write.

## Transfer an approved slot

For a single manual replacement, verify the private, processed replacement and the source in the owner inventory. Cancel the original first. Confirm that the slot is empty. Then call `youtube_video_schedule` for the replacement with the original timestamp and `publicationIntent: true`. Verify the complete inventory shows only the replacement in that slot.

For staged replacements the operator can set `YOUTUBE_APPROVED_SLOT_SWAPS` to a JSON array of explicitly approved assignments. Default is `[]`. Each assignment requires these fields.

| Field | Meaning |
| --- | --- |
| `connectionId`, `expectedChannelId` | Exact owner connection and channel |
| `originalVideoId`, `replacementVideoId` | Distinct source and target video IDs |
| `publishAt` | Existing source booking, including UTC offset |
| `expiresAt` | Short approval window ending before release |
| `cancellationIntent` | Boolean true, for this assignment only |

Configuring an assignment never changes YouTube. Verify the approved mappings in `youtube_connection_status.scheduleControls` before scheduling. An authenticated `youtube_video_schedule` call with the exact target ID, time and publication intent executes the transfer. Expired, ambiguous or mismatched assignments for the target are rejected. A verified repeat is a no-op. Clear the configuration to `[]` after use.

The transfer needs more than five minutes of lead time, two processed and unrestricted private videos, and exclusive occupancy by the original. YouTube performs two separate writes. LotLister checks the vacant slot and both videos between writes and reads both again afterward. A definitive rejection may allow verified restoration of the original. After a timeout, concurrent change or uncertain result, refresh both IDs and the complete inventory. Never assume a slot is open. Do not unlist, delete or upload additional copies to recover.

## Routine operations

Use `youtube_channel_inventory` for the complete owner list and its production summary. Use `youtube_channel_operations_get` for just the operational view. The summary lists scheduled videos, exact-time collisions and status warnings. The uploads section returns up to 50 active or uncertain jobs plus recent held, failed, rejected and thumbnail cases. Check `truncated` and `unavailable` before drawing conclusions. Confirm affected job IDs with `youtube_upload_status`. Respect retry deadlines. Reconcile uncertain transfers against owner inventory before creating any other job.

A channel can opt into 48-hour slot coverage via the service's `YOUTUBE_CHANNEL_GRIDS` JSON array. Each entry has `connectionId`, `expectedChannelId`, and `grid` with an IANA `timeZone` and unique local HH:mm strings in `times`. The operations tool also accepts a read-only grid override. Coverage is informational. Check exact video IDs and processing details before marking a release ready. An open slot does not establish approval to publish.

For routine transfers use `youtube_video_replace_schedule` with the owner binding, both video IDs, `expectedPublishAt`, `publicationIntent: true` and `cancellationIntent: true`. It requires no service configuration. Use `youtube_video_reserve_slot` with `expectedPublishAt: null` to fill a verified vacancy or pass an exact timestamp to move a single booking. Both actions require prior owner authorization for the corresponding release. Reread live inventory and confirm the exact private status, timestamp and single occupant afterward.
