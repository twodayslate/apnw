# Private notification inboxes

A private inbox addresses one verified app installation. It is separate from
collaboration channels and does not create a user-account directory. An account
with several devices needs a separate, authenticated account-to-inbox mapping
owned by that app's backend. Never infer identity from an App Attest key or APNs
token, or join shared App Attest evidence into this directory.

## Registration

Generate four independent 32-byte random values: channel capability,
administrator capability, installation ID, and installation capability. Encode
each as canonical unpadded base64url and persist them in ThisDeviceOnly Keychain
items. These are dedicated inbox credentials: do not distribute them through
collaboration pairing or expose them to Explorer.

Use `APNWProvisioningClient.registerInbox` from AppServices, with the existing
shared App Attest identity. Repeat registration for every APNs token callback,
reusing the credentials. Registration requires the same enrollment, current
distribution/fraud policy, fresh challenge, assertion, and global counter checks
as channel provisioning. There is no unsigned fallback.

For another client, call `POST /v1/apps/{appID}/app-attest/challenge` with:

```json
{"keyID":"<App Attest key>","purpose":"provision_inbox","installationID":"<installation ID>","deviceToken":"<lowercase hex token>"}
```

Supply `Authorization: Bearer <channel capability>`,
`X-Channel-Admin-Authorization: Bearer <administrator capability>`, and
`X-Installation-Authorization: Bearer <installation capability>` on both the
challenge and registration requests. Enrollment requests use the existing
`attest_key` flow without those headers or registration fields.

The binding digest is SHA-256 of these UTF-8 values joined by a single LF, with
no trailing LF:

```text
apnw-inbox-binding-v1
PUT
provision_inbox
<development or production>
<appID>
<lowercase hex SHA-256 of decoded channel capability bytes>
<lowercase hex SHA-256 of decoded administrator capability bytes>
<lowercase hex SHA-256 of decoded installation capability bytes>
<installation ID>
<lowercase hex device token>
```

Use the existing assertion protocol: `clientDataHash = SHA256(challengeBytes ||
bindingDigestBytes)`. Decode `challenge` from base64url to obtain challengeBytes.
Send `PUT /v1/apps/{appID}/inbox` with `keyID`, `challengeID`, base64 `assertion`,
`installationID`, and `deviceToken`. A new registration returns 201; an update
returns 200. Both return `{"registered":true,"recipientID":"<64 hex characters>"}`.

The opaque recipient ID may be displayed as a support address. Possession does
not permit publishing, registration, removal, or reading an APNs token. The
inbox permanently reserves its installation ID, installation credential digest,
and administrator digest, including after unregistering. Shared registration,
publication, and provisioning endpoints reject private inboxes. Existing shared
channels cannot be converted to private inboxes.

On logout, account switching, or revocation, use the existing authenticated
`DELETE /v1/apps/{appID}/device` with the channel and installation capabilities.
Queued work checks the current registration before delivery. A push already
accepted by APNs cannot be recalled. Destroy local credentials when retiring
the installation; use fresh ones for a new identity context.

Re-registering after removal starts a new delivery generation, including when
APNs cleanup removed the old token. Earlier queued deliveries cannot target the
new registration. Repeating registration with the same active token preserves
its generation and pending deliveries.

## Trusted operator sender

APNW exports the named `NotificationSender` WorkerEntrypoint. There is no public
HTTP notification-sending route. Bind this entrypoint only into a trusted server
that authenticates and authorizes operators, such as Gateway Explorer:

```toml
[[services]]
binding = "PUSH_NOTIFICATIONS"
service = "apnw-prod"
entrypoint = "NotificationSender"
```

Use `apnw-dev` for development, with separate Access policies and bindings.
Granting this binding grants sending authority for the configured APNW apps;
the caller must enforce its own operator and app allowlists. Do not expose a
public pass-through proxy or forward a browser-supplied actor header.

`configuration()` returns `{environment, apps: [{appID, title, interruptionLevels}]}`. `send(request)`
requires a POST Request with a JSON body containing exactly `appID`,
`environment`, `recipientID`, `event`, and `data`, with optional validated
`options`. Set `x-notification-actor` to
the verified operator subject, `idempotency-key` to a lowercase UUIDv4, and
`event-created-at` to the original RFC3339 creation time. Reuse both values and
the exact body on retries. Existing payload, timestamp, rate, delivery, queue,
and idempotency limits apply.

The sender rejects shared channels, unknown apps/inboxes, environment mismatch,
and unregistered recipients. It uses the configured fallback alert and reserved
`apnw` envelope; it never accepts arbitrary `aps` values. A successful response
means APNW processed or queued the request, not that a device displayed it.

Events retain the initial operator subject in `events.sender_subject` under the
existing seven-day event retention. This audit field stays with the private
Durable Object; it does not contain capabilities or an APNs token. Event data
uses the existing event storage and must not contain sensitive notification
copy. Operational logs retain their existing privacy boundary.

Policy, notification options, scoped `cancel(request)`, and installation
consumption use the [notification delivery contract](notification-delivery.md).
Operator cancellation/replacement/coalescing is scoped to the verified subject;
owner policy stays authenticated with the installation capability.

## Rollout

Deploy APNW first, then the Swift registration client and Explorer sender.
Existing Channel Objects migrate from schema 2 to 3 on access, adding the private
owner table and nullable audit column. Shared registrations and events survive
the migration. No new Durable Object class or D1 binding is required. Once an
object reaches schema 3, use a schema-3-compatible Worker for rollback; older
Workers reject newer schemas. Disabling the Explorer feature is an immediate
way to stop operator sends without rolling back APNW.
