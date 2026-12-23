# Notification delivery contract (v1)

APNW accepts bounded notification options, constructs `aps` and APNs headers,
and applies each registration's authenticated policy. Application event/data
remain opaque. The generic fallback title/body and `mutable-content` stay in
place. No option accepts arbitrary APNs payload fields, headers, or alert text.

## Publication options

Both `POST /v1/apps/{appID}/events` and `NotificationSender.send(request)` accept
an optional `options` object. Existing callers may omit it. Reuse the complete
canonical options, data, exclusion, original `Event-Created-At`, and
`Idempotency-Key` on retries. Changing options returns `409`. The idempotency key
is also the stable notification ID in `apnw.notificationID`.

```json
{
  "event": "check.request",
  "data": { "record": "opaque-record-reference" },
  "options": {
    "category": "checks",
    "interruptionLevel": "active",
    "expiresAt": "2026-12-24T04:00:00Z",
    "quietHoursHandling": "defer",
    "threadID": "pairing-opaque-id",
    "replacement": { "key": "check-opaque-id", "revision": 3 },
    "supersedes": ["0678a890-6f7f-4e10-b0eb-82322dfe17f2"],
    "transportPriority": 10
  }
}
```

| Option | Values and meaning |
| --- | --- |
| `category` | Opaque routing category; independent of Apple's action category. Omitted means uncategorized. |
| `interruptionLevel` | `passive`, `active` (default), `time-sensitive`, `critical`. |
| `sound` | `default` (default), `none`, or `{ "criticalVolume": 0.0 }` through `1.0`. Critical requires this last form. Passive always omits sound. |
| `expiresAt` | Absolute UTC RFC3339 timestamp, milliseconds optional. At most 72 hours after the event creation time. Default: one hour after initial acceptance. Stored once; retries never extend it. |
| `quietHoursHandling` | `defer`, `discard`, `passive`, or `combine`, constrained by recipient policy below. |
| `threadID` | Visual grouping using Apple's `thread-id`. Individual alerts remain individual. |
| `replacement` | Logical key and nonnegative safe-integer revision. Higher revisions retire earlier pending revisions atomically. |
| `supersedes` | Up to 32 UUIDv4 notification IDs to retire in the same transaction. Must not include this notification's own ID. |
| `coalesce` | `{key, mode, windowSeconds, revision?}` or `{keys, mode: "digest", windowSeconds}`; described below. |
| `transportPriority` | `5` or `10` (default). Independent of interruption level. |

Opaque category/thread/replacement/coalescing keys are 1–64 ASCII characters
from `A-Z a-z 0-9 . _ : @ -`. Supersession IDs are lowercase UUIDv4 values.
Unknown fields, invalid revisions, dates, sounds, and oversized bodies/payloads
are rejected. The complete device payload, including identity/options and
summary references, remains limited to 4,096 bytes. Validation includes the
default active interruption level before acceptance. Digests split into smaller
groups when needed to fit. Previously accepted work that cannot fit after a
fallback configuration change is retired rather than retried indefinitely.

Time Sensitive requires app configuration `notificationCapabilities.timeSensitive`.
Critical requires `notificationCapabilities.criticalAlerts`, Apple's approved
entitlement, and device authorization. Both flags default to false, including
for CoC until its signed configuration is verified. Requests for unconfigured
urgent levels return `400 unsupported_interruption_level`. Critical requests
without an explicit bounded critical sound return `400 invalid_request`.

Recipient policy can only reduce the requested interruption level. APNW selects
the highest permitted level no higher than requested; if none is permitted it
retires the alert. Withdrawing an app capability also reduces pending requests
to active before evaluating policy and quiet hours. Time Sensitive remains
subject to system/user controls; recording a policy grant cannot manufacture
an entitlement or override Apple's authorization. Neither urgent level bypasses
category opt-outs. Quiet-hour exceptions require an explicit recipient grant.

## Registration policy and concurrency

Policy is scoped to the existing channel/inbox registration. Only its owner can
read or update it, using both channel capability and
`X-Installation-Authorization`. Public policy operations never grant operator
sending authority. Installation identifiers remain in request bodies.

Read the last acknowledged revision with `POST /v1/apps/{appID}/device/policy`:

```json
{ "installationID": "<installation ID>" }
```

The response is `{ "revision": 0, "policy": { ... } }`. Write a complete policy
using `PUT` to the same path:

```json
{
  "installationID": "<installation ID>",
  "expectedRevision": 0,
  "policy": {
    "enabled": true,
    "categories": ["checks", "comments"],
    "allowedInterruptionLevels": ["passive", "active"],
    "quietHours": {
      "start": "22:00",
      "end": "08:00",
      "timeZone": "America/New_York"
    },
    "quietHoursHandling": "defer",
    "urgentExceptions": []
  }
}
```

A successful write returns `{ "revision": 1 }`. A stale revision returns `409`.
An exact retry of the last successful write returns its acknowledged revision;
a competing or delayed write cannot restore older preferences. After a conflict,
read current policy and reconcile the user's current desired state. Do not
blindly replay a stale snapshot with a new revision.

Defaults for old/new registrations: enabled, all categories (`categories: null`),
passive/active permitted, no quiet hours (`quietHours: null`), defer handling, and
no urgent exceptions. An array is an allowlist; unknown and uncategorized events
are denied unless `categories` is null. An empty array disables all categories.
New category IDs require no server deployment. `allowedInterruptionLevels: []`
disables visible alerts. Urgent exceptions may contain only permitted
`time-sensitive`/`critical` values. Preferences survive active token rotation,
unregistration, and APNs token cleanup. Re-registration restores the last
acknowledged policy atomically only when the installation owner credential
matches. If the previous owner/policy is unavailable or differs, the returning
registration starts disabled until its owner acknowledges a desired policy.
This also applies to registrations removed before schema 5 could retain their
policy. A genuinely new installation keeps the defaults above. Policy revisions
remain monotonic across registration generations and advance on token rotation;
delayed writes from the old generation conflict instead of becoming eligible
against revision zero.

Quiet hours recur every local day. Start is inclusive, end exclusive; start
later than end crosses midnight. Equal endpoints silence all day. Repeated
boundaries use the first occurrence; nonexistent boundaries advance to the first
valid minute. This includes non-hour daylight-saving transitions. All-day work
remains held until expiration or a policy edit. Clients report the IANA zone
after travel when execution is possible. APNW uses the last acknowledged zone.

Recipient handling is authoritative:

- `discard`: permanently retire during quiet hours. Publishers cannot weaken it.
- `defer`: hold until the next allowed time, subject to expiration. A publisher
  may request discard, but cannot request passive delivery around this policy.
- `passive`: allow a passive alert during quiet hours if passive is permitted.
  A publisher may instead request defer or discard.
- `combine`: defer during quiet hours; combine only eligible events sharing a
  digest key. Events without digest metadata defer individually. APNW
  never invents a domain grouping or combines protected content itself.

An explicit recipient urgent exception permits that effective level during
quiet hours, while enabled/category/expiration restrictions still apply.
Disabling or excluding a category retires its held work in the policy
transaction. Re-enabling never replays retired work. A schedule/zone edit wakes
held work for reevaluation. Filtering runs at acceptance and immediately before
each direct, queued, recovered, or retried submission.

## Independent coalescing, grouping, and replacement

`coalesce` accepts a 1–3,600 second window. Each member becomes eligible after
its original acceptance time plus this window, and after quiet hours if held.

- `mode: "latest"` requires `revision`. Within a logical coalescing key, a higher
  revision retires older pending revisions. Same/lower revisions with a new
  notification ID are retired. Retry the original ID for the same revision.
  This mode requires a single `key`; multiple-key replacement is not defined.
- `mode: "digest"` prohibits `revision`. At release, combine up to 16 eligible
  pending events for the same installation generation, sender, selected key, category,
  thread, requested level/sound, handling, and transport priority. Remaining
  members form subsequent bounded summaries. Cancellation/expiration of a
  member before submission excludes it. Members retain independent lifecycle
  records until the summary submission; a crash cannot revive those claimed.

Digests accept either the existing `key` string or an ordered `keys` array of
1–8 opaque keys, never both. Duplicates are removed while preserving first
occurrence. For example, comments may prefer a record digest and fall back to
a project digest:

```json
{
  "category": "comments",
  "threadID": "project:42",
  "coalesce": {
    "keys": ["record:123:comments", "project:42:comments"],
    "mode": "digest",
    "windowSeconds": 60
  }
}
```

The event whose delivery is being prepared leads the group. APNW tries its keys
in order and selects the first with eligible compatible peers. Every member
must share that selected key; overlaps do not transitively merge unrelated
groups. A member may be claimed by another leader before its own turn, so key
order is a leader preference, not a global grouping guarantee. Once accepted
or ambiguously submitted for an installation, the event cannot join a second
summary through another key. A timeout or network failure after starting an
APNs request leaves every claimed member `unknown`; APNW does not retry those
members because the missing response may conceal acceptance. Failures before
starting a request and explicit retryable APNs rejections remain retryable.

The existing single delivery row per event/installation owns all memberships:
consumption, cancellation, replacement, expiry, and generation changes affect
every key together. Key membership never broadens sender or recipient scope.
Candidate lookup returns at most 15 peers per key and filters incompatible or
not-yet-eligible events before that limit. Each member keeps its own coalescing
deadline. For cross-record digests, use a shared `threadID` or omit it; different
visual threads remain incompatible even when keys overlap.

Keep the original canonical options on retries. Changing key preference order
changes the idempotency fingerprint. Existing single-key fingerprints are
preserved; switching an accepted request from `key` to `keys` requires a new
notification identity.

A summary retains fallback copy and produces this reference envelope:

```json
{
  "version": 1,
  "event": "note.comment",
  "data": {},
  "notificationID": "<leader UUIDv4>",
  "summary": {
    "version": 1,
    "key": "project:42:comments",
    "events": [
      { "id": "<leader UUIDv4>", "event": "note.comment" },
      { "id": "<member UUIDv4>", "event": "note.comment" }
    ]
  }
}
```

The app loads authorized state using these references and renders a bounded
summary locally. `summary.key` identifies the selected group for the renderer;
it is additive version-1 metadata, and older summaries may omit it. APNW never
formats domain text. A one-member digest uses its
ordinary event/data envelope. Summary expiration is the earliest member expiry.
If that deadline passes before submission, only expired members retire. Live
members return to pending delivery and the recovery alarm wakes their batches
for regrouping with their original individual expirations.

`threadID` groups visually and preserves individual notifications. Logical
replacement and latest coalescing are independent namespaces; they can compose
with grouping and explicit supersession. Their APNs collapse identifier is a
bounded hash scoped to the Channel Object and operator subject. Independent
alerts use their own event identity. Multi-member digest submissions use the
leader's event identity even when members have replacement keys, so replacing
one member cannot collapse an unrelated member's accepted summary. A one-member
digest retains its ordinary replacement behavior.
No key can replace, combine, or cancel work in another app/channel/inbox.
Operator subjects also isolate their own inbox work.

Ordering uses application-supplied monotonic integer revisions, never device
wall-clock ordering. Accepting a new revision, recording its head, and retiring
predecessors is one SQLite transaction under the submission lock. A stale
revision never executes its `supersedes` side effects. Exact idempotent retries
return the original state without repeating replacement effects.

## Cancellation and foreground consumption

Canonical senders use `POST /v1/apps/{appID}/events/cancel` with the channel
capability and original idempotency/timestamp headers. The JSON body contains
`ids` (1–32 notification UUIDs), `replacement: {key, revision}`, or both.
Replacement cancellation retires revisions up to and including the supplied
revision; it cannot retire a newer revision. Latest-coalescing members may be
cancelled by notification ID. Cancellation is allowed before publication and
creates a tombstone, preventing a late publish from reviving the work.

Trusted inbox senders call `NotificationSender.cancel(request)` with `appID`,
`environment`, `recipientID`, and the same cancellation fields, plus a verified
`x-notification-actor`. Its authority is scoped to that actor's work. The public
canonical cancellation endpoint rejects private inboxes. Only the existing
owner credential may consume their alerts through the public endpoint.

Foreground catch-up uses `POST /v1/apps/{appID}/events/consume` with both channel
and installation capabilities and `{installationID, ids}`. It retires only that
installation generation's pending rows, including controls arriving before the
publish. It does not suppress another installation. Consumption does not accept
a logical replacement key; enumerate the stable IDs actually consumed.

Both controls return only `{ "accepted": true }`, including unknown IDs. They
remain available while visible notifications are muted. Reuse control ID,
original timestamp, and the exact body on retries; mismatches return `409`.
Controls are independent of publish idempotency IDs. No response exposes target,
remaining, matched, or delivered counts.

## Durability, limits, and rollout

Schema 4 migrates lazily and transactionally from schema 3. It adds policy and
revision fields, fixed event expiration/options, persisted recipient/batch due
times, registration-generation reservations, and scoped control/retirement
history. Existing pending events get expiration `created_at + 1 hour`; very old
pending work expires instead of acquiring a renewed deadline. Existing request
fingerprints remain valid when options are omitted or empty.

Schema 5 retains the last acknowledged policy and its owner credential digest
in the existing generation reservation, and indexes recipient status by
installation so policy edits do not scan other installations' delivery history.
The migration copies policies from active registrations; removed registrations
without retained policy return disabled until their owner sets a policy.

Schema 6 indexes digest memberships, backfills existing single-key events, and
stores at most eight membership rows per digest event. Membership insertion is
part of the publication transaction. These rows are pruned with their completed
events and cleared on channel closure; event fingerprints and expiration stay
unchanged during migration.

The existing single recovery alarm chooses the earliest outbox, processing
lease, queue recovery, quiet/coalescing due time, completed-event retention, or
retirement-history deadline. Each recovery turn queues at most 100 batches;
each batch has at most 100 recipient rows and six concurrent submissions. The
backlog drains in bounded turns after quiet hours and outages. Queue messages
for held work are acknowledged; the persisted due time owns its next wakeup.
Late producer enqueue acknowledgments cannot overwrite schedules established
by delivery, policy edits, or regrouping, even when that work is already due.
There is no dependence on an in-memory timer or extension execution.

Event, control, and retirement history lasts seven days; clients must stop
retrying after 72 hours. Revisions are scoped to this history horizon. Persist
canonical application revisions and never republish an old revision as new
work. Registration generation reservations last until channel closure, including
after APNs cleanup, so deleted tokens cannot reuse a snapshot generation.
Each unique installation leaves one reservation row with its last policy;
this remains local to its channel/inbox. Token rotation retires pending rows
for the old generation.

Deploy APNW first, then typed AppServices clients and operator clients. Clients
should feature-gate options/policy until this version is available, preserve
existing notification opt-ins, and acknowledge desired policy before switching
the visible-delivery owner. Roll back only to a schema-6-compatible Worker.
Disable new sender options at the caller to pause rollout without downgrading
the storage schema. There are no new bindings or global device directories.

## AppServices and Explorer integration

The exported TypeScript `NotificationOptions`, `DeliveryPolicy`, `Replacement`,
and `Cancellation` types in `src/notification.ts` define the wire contract.
Matching AppServices APIs should expose Codable/Sendable equivalents, all four
interruption levels (with Swift raw values `time-sensitive` and `critical`),
registration policy read/CAS update, canonical cancellation, and installation
consumption. Dates encode as UTC RFC3339, UUIDs lowercase. Model routing category,
thread, coalescing mode/window, and replacement revision separately. Preserve
exact accepted payload/options, event/control IDs, timestamps, and acknowledged
policy revisions durably across retries; surface `409` for reconciliation.

`NotificationSender.configuration()` now includes each app's configured
`interruptionLevels`. Explorer should use this list, expose category, expiration,
thread, quiet handling, and coalescing/replacement controls as bounded typed
fields, and offer cancellation separately. It must retain its operator/app
allowlists, never trust a browser-supplied actor, and send the same options
through its backend's `send` binding. No arbitrary `aps` or header editor is
part of this contract. Requesting unavailable urgent levels must show the
server's validation error without automatically escalating or bypassing policy.
These AppServices/Explorer consumer changes ship in their own repositories;
this APNW release provides the server methods and shared integration contract.

## Apple's boundary and device validation

APNW can reliably retire work it has not submitted. `thread-id` and
`apns-collapse-id` have different purposes and neither provides general recall.
APNs may deliver an earlier submission during subsequent quiet hours, and a
server cancellation cannot instantly remove an already accepted/displayed alert.
A `200`/`202` indicates server processing/acceptance, never proof of display.
See Apple's [payload fields](https://developer.apple.com/documentation/usernotifications/generating-a-remote-notification),
[APNs headers](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns),
and [Critical prerequisites](https://developer.apple.com/documentation/usernotifications/unnotificationinterruptionlevel/critical).

The app must own publication after its canonical mutation commits, durable
retry identity, stale-record reconciliation/cancellation, authorized routing,
privacy-aware rendering, and delivered-notification cleanup. Treat unknown
schemas, inaccessible/stale records, unavailable protected storage, and extension
timeouts as reasons to retain generic fallback text. Do not depend on a service
extension running or returning empty text to suppress an alert. Maintain one
visible-delivery owner for each migrated event kind, preserve explicit local
reminders, and never equate APNW acceptance with presentation/history.

When the app executes, enumerate delivered notifications, inspect their stable
`apnw.notificationID` (and summary members), reconcile canonical access/revision,
and remove stale items using their actual `UNNotificationRequest.identifier` via
[`removeDeliveredNotifications(withIdentifiers:)`](https://developer.apple.com/documentation/usernotifications/unusernotificationcenter/removedeliverednotifications(withidentifiers:)).
Do not assume the raw event UUID equals Apple's request identifier; APNW scopes
and hashes collapse identifiers. Reconcile whole summaries when any member is
stale and rebuild local presentation if appropriate.

Physical-device checklist (requires a signed client, real APNs credentials, and
app authorization; automated server tests do not establish these outcomes):

- [ ] Validate passive/active and configured Time Sensitive/Critical with the
  matching entitlement, sound, authorization denial, and system controls.
- [ ] Suspend the app; hold overnight work, release at the acknowledged boundary,
  and confirm expired/resolved/cancelled/replaced work never submits later.
- [ ] Change categories, quiet schedule, zone, authorization, and account context
  while held; verify acknowledgements and no replay after re-enabling.
- [ ] Exercise DST gaps/repeats, all-day quiet hours, travel, prolonged offline
  periods, token rotation, unregister/re-register, and device restart.
- [ ] Compare grouped individual alerts with bounded summaries and latest-only
  updates; verify foreground consumption leaves another installation eligible.
- [ ] Exercise record/project key overlaps, key preference, and the selected
  summary key in the renderer; confirm each member appears only once per device.
- [ ] Exercise the generic fallback, unavailable extension/protected storage,
  revoked record access, delivered-alert cleanup, and local reminder ownership.
