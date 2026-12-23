# APNW HTTP API

All responses set `Cache-Control: no-store`, HSTS, `Referrer-Policy:
no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and a
random request ID. There is no CORS policy.

Unknown apps, malformed capabilities, unauthorized installations, closed
channels, unprovisioned channels, and rejected App Attest evidence use the same
opaque `404` response where practical.

All JSON endpoints require `Content-Type: application/json`. Bodies are limited
to 8 KiB while streaming, must be UTF-8 JSON objects, and reject unknown or
duplicate member names.

## Credentials

The channel capability is sent as:

```http
Authorization: Bearer <43-character canonical base64url>
```

The independent role capabilities are sent as:

```http
X-Channel-Admin-Authorization: Bearer <admin capability>
X-Installation-Authorization: Bearer <installation capability>
```

Header parsing permits exactly `Bearer`, one ASCII space, and one canonical
32-byte secret. Lists, padding, extra whitespace, control characters, and
alternate schemes are rejected.

## App Attest

Apple's `keyID` is accepted in its canonical standard-base64 form or canonical
unpadded base64url form and must decode to 32 bytes. App Attest is available only
to the main app, not ordinary app extensions.

### Register a key

1. Generate and persist an App Attest key ID.
2. Request:

```http
POST /v1/apps/{appID}/app-attest/challenge
Content-Type: application/json

{"purpose":"attest_key","keyID":"<Apple key ID>"}
```

3. Decode the returned unpadded-base64url `challenge` and calculate
   `SHA256(challengeBytes)`.
   The response includes `challengeID`, `challenge`, `expiresIn: 300`,
   `registered`, `keyStatus` when supplied by the shared Worker, and
   `serviceStatus`. Registration reports the shared key record. A registered
   usable key skips enrollment and proceeds to provisioning. A revoked key
   remains registered and cannot provision.
   `serviceStatus: "receipt_expired"` reports a receipt renewal requirement
   without changing registration. Swift throws `enrollmentRenewalRequired`.
   Explicitly call `identity.resetEnrollment()` to enroll one shared replacement
   when recovery requires fresh evidence. Gateway can continue using the
   existing key until that reset. An unknown shared key requires enrollment.
4. Pass that digest to `attestKey(_:clientDataHash:)`.
5. Submit:

```http
POST /v1/apps/{appID}/app-attest/keys
Content-Type: application/json

{
  "keyID":"<Apple key ID>",
  "challengeID":"<UUID from APNW>",
  "attestationObject":"<standard-base64 CBOR>"
}
```

Keep the key ID, challenge ID and attestation together until registration is
confirmed. After a timeout or `503`, request an `attest_key` challenge for the
same key to check `registered`. If true, proceed to provisioning. Otherwise
retry the original submission with bounded backoff while its five-minute
challenge remains valid. A new challenge ID cannot replace the original one.
APNW accepts one in-flight enrollment per challenge and returns `503` for an
overlapping attempt. A successful enrollment or definitive rejection consumes
the challenge. This retry procedure applies only to enrollment.

When the shared Worker verifies the proof but excludes the build, APNW returns
HTTP `403` with `error.code` set to `build_not_allowed` and the rejecting revision
in `error.buildPolicyId`. Policy can change after challenge issuance. Discard
the consumed proof and associate the denial with the installation that generated
it. Compare the revision on the denial to future challenges. Older Workers may
omit the revision. Invalid enrollment evidence still receives an opaque `404`.

Registration checks preserve pending enrollment challenges without extending
their expiry. Each key can have eight outstanding challenges. If all eight
are pending enrollments, requests for a new challenge return `429` with
`Retry-After`. Existing challenges can still be submitted until they expire.

Through the private shared Worker and APNW's policy checks, the server
verifies exactly one bounded CBOR object, the two-certificate chain to the
configured Apple root, certificate validity and constraints, Apple nonce,
credential/public-key match, RP ID, AAGUID environment, zero counter, and
distribution extensions. It stores a second-order key reference, SPKI public
key, counter, and policy signals in APNW. The shared service retains the original
verified enrollment evidence for reuse by other trusted service audiences.
APNW verifies the enrollment receipt, sends its base64 encoding to Apple's
matching App Attest environment, and verifies the fresh PKCS#7 receipt.
Both receipts chain to Apple Root CA G3. APNW checks the App ID and extracts
the public key from the DER certificate in field 3 to match the enrolled key.
The latest signed receipt is refreshed after its `notBefore` time.
If it expires between challenge issuance and provisioning, the server returns
`409` with `error.code: "enrollment_required"`. Start provisioning again with a
fresh challenge; the Swift client returns the response without automatically
replaying the provisioning transmission.

The checked-in app policy in `src/apps.ts` rejects channel provisioning while a
verified risk metric exceeds `maxFraudRiskMetric`. Temporary Apple,
authentication-key, or network failures leave a never-accepted receipt pending
and schedule bounded retries; they do not impose a global channel or throughput
limit. Once a key is blocked, refresh failures cannot make it usable again.

### Provision a channel

Request a challenge while presenting both channel and administrator
capabilities:

```http
POST /v1/apps/{appID}/app-attest/challenge
Authorization: Bearer <channel capability>
X-Channel-Admin-Authorization: Bearer <admin capability>
Content-Type: application/json

{"purpose":"provision_channel","keyID":"<Apple key ID>"}
```

The assertion's `clientDataHash` is reproducible by the app:

```text
channelDigest = hex(SHA256(channelCapabilityBytes))
adminDigest = hex(SHA256(adminCapabilityBytes))

bindingDigest = SHA256(UTF8([
  "apnw-provision-binding-v1",
  "PUT",
  "provision_channel",
  environment,
  appID,
  channelDigest,
  adminDigest
].joined(separator: "\n")))

clientDataHash = SHA256(challengeBytes || bindingDigest)
```

APNW accepts Apple's 37-byte assertion data with or without the AT flag.
If present, the distribution and build extensions follow the counter.
APNW recognizes both `validationCategory` and `bundleVersion` and their
`apple_validation_category_01` and `apple_bundle_version_01` forms. Sending
both names for the same property is ambiguous and fails validation.

Generate the App Attest assertion with that hash, then submit:

```http
PUT /v1/apps/{appID}/channel
Authorization: Bearer <channel capability>
X-Channel-Admin-Authorization: Bearer <admin capability>
Content-Type: application/json

{
  "keyID":"<Apple key ID>",
  "challengeID":"<UUID from APNW>",
  "assertion":"<standard-base64 CBOR>"
}
```

APNW validates the RP ID, policy extensions, environment, and capability binding.
The shared Worker verifies the signature and atomically advances the strictly
increasing counter across both gateway and APNW requests. APNW mirrors the
accepted counter in its policy cache before provisioning. Provisioning
is idempotent only with the same administrator digest.

See [shared App Attest configuration](shared-app-attest.md).

## Device registration

`installationID` and the installation capability are independent random
32-byte values created once per app installation and persisted using
ThisDeviceOnly Keychain protection.

```http
PUT /v1/apps/{appID}/device
Authorization: Bearer <channel capability>
X-Installation-Authorization: Bearer <installation capability>
Content-Type: application/json

{"installationID":"<base64url>","deviceToken":"<hex APNs token>"}
```

The first call creates the registration. Later calls require the same
installation capability and replace a changed APNs token with a new token
version. A token owned by another installation is rejected instead of silently
moving it.

```http
DELETE /v1/apps/{appID}/device
Authorization: Bearer <channel capability>
X-Installation-Authorization: Bearer <installation capability>
Content-Type: application/json

{"installationID":"<base64url>"}
```

A correctly authorized deletion is successful when already absent. The
installation ID is in the body so it does not enter edge request-target logs.

## Publish

```http
POST /v1/apps/{appID}/events
Authorization: Bearer <channel capability>
Idempotency-Key: <lowercase UUIDv4>
Event-Created-At: <RFC3339 timestamp>
X-Installation-Authorization: Bearer <required only for exclusion>
Content-Type: application/json

{
  "event":"check.response",
  "data":{
    "event_id":"7E6A9D8C-...",
    "revision":3
  },
  "excludeInstallationID":"<optional base64url>"
}
```

`event` is an application-defined lowercase identifier of at most 64
characters. `data` is an optional JSON object and defaults to `{}`. APNW wraps
the values without interpreting their schema:

```json
{
  "aps": {
    "alert": {
      "title": "<app fallback title>",
      "body": "<app fallback body>"
    },
    "interruption-level": "active",
    "sound": "default",
    "mutable-content": 1
  },
  "apnw": {
    "version": 1,
    "notificationID": "<publish idempotency UUID>",
    "event": "check.response",
    "data": {
      "event_id": "7E6A9D8C-...",
      "revision": 3
    }
  }
}
```

The complete APNs payload may not exceed 4,096 bytes. APNW owns `aps`; clients
cannot submit APNs headers, alert copy, actions, or other reserved fields.
Apps should send opaque identifiers or encrypted values rather than sensitive
plaintext. A Notification Service Extension can use the envelope to construct
the final notification locally.

The timestamp must be no more than five minutes in the future or 72 hours in
the past. The same idempotency key, exact timestamp, event, canonical data, options, and
exclusion must be reused for retries; any mismatch returns `409`. JSON object
key order does not affect the canonical data digest.

Small snapshots deliver directly. Larger snapshots are partitioned into
100-target batches and accepted into the Durable Object outbox and Cloudflare
Queue. Responses disclose no target or delivery counts:

```json
{
  "eventID": "7fb31c36-6d8f-4cc8-9722-66a188e667c2",
  "deliveryMode": "queued",
  "state": "accepted"
}
```

Direct responses use `200`; queued or transiently deferred responses use `202`.
The server retains the canonical request digest and terminal state for seven
days. Clients must stop retrying after 72 hours.

## Notification delivery options and controls

Publishes now accept an optional typed `options` object. Owner-authenticated
`device/policy` read/update, `events/cancel`, and `events/consume` operations
support recipient preferences and pending-alert reconciliation. See the
[notification delivery contract](notification-delivery.md) for complete fields,
revision ordering, quiet-hour/DST semantics, scopes, backward-compatible defaults,
summary envelope, expiration, retention, SDK coordination, and device validation.

## Close

```http
DELETE /v1/apps/{appID}/channel
Authorization: Bearer <channel capability>
X-Channel-Admin-Authorization: Bearer <admin capability>
```

The request has no body. Closure removes device and delivery state and leaves a
permanent tombstone. The old channel capability can never be reprovisioned.

## Health and absent surfaces

`GET /health` returns only status, deployment environment, and service version.

There are no list, history, statistics, route, deep-link, dashboard, or
token-introspection endpoints. Application data is accepted only as part of an
authenticated publish and is not exposed through a read API.

## Private notification inboxes

For the App Attest-bound `/inbox` registration endpoint and private
`NotificationSender` service binding, see [private inboxes](private-inboxes.md).
These are separate from the collaboration-channel capabilities documented above.
