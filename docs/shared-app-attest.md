# Shared App Attest

APNW uses the private [twodayslate/app-attest](https://github.com/twodayslate/app-attest)
Worker through the `APP_ATTEST` service binding. Gateway and APNW can share one
enrolled key and one increasing assertion counter for each logical app.

The app continues to call public APNW routes. APNW supplies the trusted
`apnw` audience internally; clients cannot select another audience or call
the private verification endpoints.

## Server configuration

Deploy the shared Worker and apply all its D1 migrations before deploying APNW.
The compatible API is merged into `main` at
[`27bf820fe3c100e4bb0b4c7d1a95b53e6dbf1d23`](https://github.com/twodayslate/app-attest/commit/27bf820fe3c100e4bb0b4c7d1a95b53e6dbf1d23),
the revision pinned by the Swift packages and server integration tests. Deploy
this revision or a compatible successor that includes these API endpoints and
database migration `0002`.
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

Before first provisioning with that key, APNW obtains the enrollment evidence
through the private binding and validates its own authenticator/distribution
policy. Historical evidence is checked at the shared Worker's trusted
enrollment timestamp. APNW then exchanges the receipt with Apple and validates
a fresh signed fraud receipt at the current time. A shared enrollment does not
bypass APNW's fraud threshold, environment restrictions, rate controls, or
capability-bound challenges. Raw enrollment evidence is kept only by the
private shared service; APNW stores its public-key/policy cache and latest
fraud receipt.

Assertions are verified and their counters advanced by the shared Worker.
APNW additionally checks its authenticator policy and mirrors the accepted
counter locally. Only after both checks does it provision a channel. A binding
outage returns `503` before a channel can be created. Developer-key bypass is
not enabled for APNW provisioning.

## Swift clients

Add this repository's `APNW` Swift package product. It supports iOS 15+,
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

The shared package documents
[pending enrollment recovery](https://github.com/twodayslate/app-attest/blob/main/docs/swift.md).
Other APNW operations continue to use their existing capability protocol and
do not require an App Attest assertion.

## Validation

`npm run check` includes a two-Worker integration suite exercising shared
counter ordering, exact binary payloads, APNW fraud policy, historical evidence,
and binding outages. `swift test
-Xswiftc -strict-concurrency=complete` exercises the provisioning adapter and
shared identity. Live development and TestFlight acceptance still require a
signed physical-device host app and real Apple credentials.
