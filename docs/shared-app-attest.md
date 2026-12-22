# Shared App Attest

APNW uses the private [twodayslate/app-attest](https://github.com/twodayslate/app-attest)
Worker through the `APP_ATTEST` service binding. Gateway and APNW can share one
enrolled key and one increasing assertion counter for each logical app.

The app continues to call public APNW routes. APNW supplies the trusted
`apnw` audience internally; clients cannot select another audience or call
the private verification endpoints.

## Server configuration

Apply the shared Worker's D1 migrations through `0003_verified_receipts.sql`
and deploy the shared Worker before deploying APNW. The integration tests pin
a compatible Worker implementation in `package.json`. Production calls use the
versioned `/v1` binding API, independently of Swift package versions. Require
atomic enrollment, retained registration on build denials, and policy revisions
on denial responses. Deploy both public adapters before requiring build
extensions or adding an allowlist.

Use separate development and production Workers/databases. The checked-in APNW
bindings select `app-attest-development` and `app-attest`, respectively.
Keep `workers_dev = false`, preview URLs disabled, and no public routes on the
shared Worker.

In each environment, configure the shared Worker's `APP_ATTEST_APPS` registry
with the same logical app ID used by APNW and gateway:

```json
{
  "chain_of_custody": {
    "appleAppIds": ["YOURTEAMID.com.twodayslate.coc"],
    "audiences": ["gateway", "apnw"],
    "allowDevelopmentEnvironment": false
  }
}
```

Use the real Apple Team ID and enable development evidence only in the
development registry. The gateway's app allowlist must include this logical
app and its permitted upstream services. APNW also requires its existing
`src/apps.ts` entry, matching Team ID, App Attest environment, root certificate,
and DeviceCheck credentials. Its `/health` now checks the private Worker/D1
binding as well as local readiness.

APNW continues to require attestation for provisioning. Gateway retains its
independent observation/enforcement rollout and per-service policy.

## Enrollment and policy

The shared Worker verifies and stores enrollment evidence, the public key,
Apple identity, environment, and global counter. A key enrolled through gateway
is visible when APNW returns a challenge with `registered: true`.

APNW keeps the original enrollment challenge during a shared Worker outage
without extending its expiry. If the shared Worker confirms registration,
APNW consumes the challenge before its own policy lookup. A later lookup
failure can be retried during provisioning with the registered key.
See [enrollment recovery](api.md#register-a-key) for the client procedure.

When checking an existing key's registration, APNW obtains the enrollment evidence
through the private binding. Historical identity evidence is checked at the shared Worker's trusted
enrollment timestamp. Current signed assertions determine distribution policy.
The configured App Attestation root verifies the
credential chain. APNW verifies the signed enrollment receipt against Apple
Root CA G3. It checks the app, key, challenge hash, and any environment
field present in the receipt. APNW sends the base64 receipt to Apple and
verifies the refreshed receipt against the same G3 root at the current time.
See [Apple's receipt guide](https://developer.apple.com/documentation/devicecheck/assessing-fraud-risk).

If the original receipt expired before first APNW use, APNW returns
`registered: true` with `serviceStatus: "receipt_expired"`. The shared Swift
identity throws `enrollmentRenewalRequired` and preserves the key for Gateway.
Call `try await identity.resetEnrollment()` explicitly when fresh evidence is
needed. The next request enrolls one replacement shared by both services.
For cached keys, APNW checks the latest verified receipt. Expiry of the original
receipt leaves a key usable when its refreshed receipt is valid. Shared-service
outages and unexpired receipt exchange failures retain the key. Known fraud
denials remain blocked when their receipt expires.

A shared build policy denial also preserves the authentic key. Its response
includes `registered: true`. The client can sign a current operation, whose
policy and fraud checks still determine whether APNW grants access.

If a receipt expires between challenge issuance and provisioning, APNW returns
`409` with `error.code: "enrollment_required"`. Start provisioning again with a
fresh challenge. Swift returns that HTTP response normally and does not replay
the provisioning transmission automatically.

A shared enrollment does not bypass APNW's fraud threshold, environment
restrictions, rate controls, or capability-bound challenges. The shared
Worker retains the original evidence. APNW stores its public key, policy
cache, and latest fraud receipt.

Assertions are verified and their counters advanced by the shared Worker.
APNW additionally checks its authenticator policy and mirrors the accepted
counter locally. Only after both checks does it provision a channel. A binding
outage returns `503` before a channel can be created. Developer-key bypass is
not enabled for APNW provisioning.

## Swift clients

Add this repository's `APNW` Swift package product. It depends on
[SwiftGateway](https://github.com/twodayslate/gateway-swift), which owns the shared
`AppAttestIdentity`; the App Attest Worker is not a Swift dependency. APNW
re-exports SwiftGateway, so APNW-only apps can create the identity with
`import APNW`. It supports iOS 15+,
macOS 12+, tvOS 15+, and watchOS 9+ at the API level; DeviceCheck determines
runtime App Attest support. Share an identity with gateway:

```swift
import SwiftGateway
import APNW

let identity = try AppAttestIdentity(
    appId: "chain_of_custody",
    scope: "twodayslate.production"
)
let gateway = try GatewayClient(
    gateway: URL(string: "https://gateway.example.com")!,
    appId: identity.appId,
    identity: identity
)
let notifications = try APNWProvisioningClient(
    baseURL: URL(string: "https://apnw.example.com")!,
    identity: identity,
    environment: .production
)
let (data, response) = try await notifications.provision(
    channelCapability: channelCapability,
    administratorCapability: administratorCapability
)
guard (response as? HTTPURLResponse)?.statusCode == 201 else {
    // Handle APNW's response before retaining the new channel.
    return
}
```

Recreate the identity with the same scope/app ID after launch, and use a
different scope for development. Enrollment, signing, and sending are serialized
across both clients in the main app. Each channel still needs an independent
pair of capabilities. The APNW client has no unsigned fallback and does not
automatically retry a failed provisioning transmission.

SwiftGateway documents
[pending enrollment recovery](https://github.com/twodayslate/gateway-swift/blob/main/docs/app-attest.md).
Other APNW operations continue to use their existing capability protocol and
do not require an App Attest assertion.

## Validation

`npm run check` verifies historical Apple-signed production and development
attestations, receipts, and a signed assertion using the
[interoperability fixtures](../test/fixtures/README.md). The two-Worker suite
uses separate test authorities for credentials and receipts to exercise shared
counter ordering, exact binary payloads, APNW fraud policy, historical evidence,
enrollment retries, D1 rollback, and binding outages. `swift test
-Xswiftc -strict-concurrency=complete` exercises the provisioning adapter and
shared identity. Live development and TestFlight acceptance still require a
signed physical-device host app and real Apple credentials.
