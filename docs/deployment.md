# Deployment runbook

## Apple preparation

For each app:

1. Enable Push Notifications and App Attest for its explicit App ID.
2. Confirm `src/apps.ts` uses the exact case-sensitive bundle ID.
3. Configure the appropriate App Attest environment entitlement for the build.
4. Obtain separate development and production APNs key material and record the
   environment restriction used by each deployment.
5. Create a DeviceCheck-enabled key for App Attest fraud receipts.
6. Set `APP_ATTEST_ROOT_CERT_PEM` to the
   [Apple App Attestation Root CA](https://www.apple.com/certificateauthority/Apple_App_Attestation_Root_CA.pem)
   for credential verification. The Worker pins
   [Apple Root CA G3](https://www.apple.com/certificateauthority/AppleRootCA-G3.cer)
   separately in `src/appattest/receipt-root.ts` for initial and refreshed
   receipts. This requires no additional secret.

Development physical-device builds use sandbox APNs and development App Attest.
TestFlight and App Store builds use production APNs and production App Attest.

## Cloudflare resources

Deploy the private shared App Attest Worker and apply all of its D1 migrations
first. Configure the app's `apnw` audience. See
[shared App Attest setup](shared-app-attest.md).

Create queues before the first deployment:

```bash
npx wrangler queues create apnw-dev-delivery
npx wrangler queues create apnw-dev-delivery-dlq
npx wrangler queues create apnw-prod-delivery
npx wrangler queues create apnw-prod-delivery-dlq
```

`wrangler.jsonc` binds separate Durable Objects, queues, DLQs, and Analytics
Engine datasets and `APP_ATTEST` service bindings by environment. Do not point both deployments at one namespace
or queue.

Production sets `workers_dev: false`. Add the intended custom domain/route in
Cloudflare before deployment and ensure there is no DNS origin or alternate
route that bypasses the Worker. Keep preview URLs and unrelated routes disabled.
HSTS is also returned by the Worker.

Cloudflare Workers Builds deploys `twodayslate/apnw` pushes to `main` to
`apnw-prod` at `https://apnw.gateway-service.app`. Use root `/`, build command
`npm run check`, and deploy command `npm run deploy:production`, with Node 24
or later. The deploy script stamps the exact Git commit into `SERVICE_VERSION`
and checks production `/health` for that same version and readiness afterward.
GitHub Actions validates the service and both bundles; Cloudflare owns the
production deploy. Keep Preview builds disabled for this production Worker.

The Apple client lives entirely in
[AppServices](https://github.com/twodayslate/app-services-swift). This repository
contains only the service; see the SDK's
[notification guide](https://github.com/twodayslate/app-services-swift/blob/main/docs/notifications.md)
for installation and client migration.

Use phishing-resistant maintainer MFA, least-privilege Cloudflare roles, and a
CI token restricted to this Worker and its required resources.

## Secrets

Set each value separately in development:

```bash
npx wrangler secret put APNS_KEY_P8
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_TEAM_ID
npx wrangler secret put APP_ATTEST_ROOT_CERT_PEM
npx wrangler secret put DEVICECHECK_KEY_P8
npx wrangler secret put DEVICECHECK_KEY_ID
npx wrangler secret put LOG_CORRELATION_KEY
```

Repeat with `--env production` using production-only values. Never copy the
production private keys to development.

`APNS_ENVIRONMENT`, `APNS_KEY_ENVIRONMENT`, and `APP_ATTEST_ENVIRONMENT` must all
match. `/health` returns `503` when their declared environments differ. Set
`SERVICE_VERSION` to the immutable release identifier. The checked-in production
value is deliberately `unset`, which fails all runtime work closed. Use
`npm run deploy:production`; it overrides the placeholder with the exact Git
commit being deployed.

`/health` also calls the shared Worker's private health endpoint, imports both Apple private keys, validates their identifier
shapes, checks the configured App Attest certificate envelope, and derives a
test correlation reference. It returns `503` without identifying the failed
secret when this local readiness preflight fails. Correlation telemetry remains
best effort for ordinary channel and queue operations.

The four `APNS_CIRCUIT_*` variables in `wrangler.jsonc` tune the documented
minimum-attempt, failure-rate, window, and suspension thresholds without a code
change. Values outside the source-bounded safety range fall back to defaults.

Review each app's `maxFraudRiskMetric` in `src/apps.ts` before release. It is a
rolling device-level abuse signal, not a user limit. Changing it requires a
deployment; do not place the threshold in an unreviewed runtime secret.

## Preflight

```bash
npm ci
npm run check
npx wrangler deploy --dry-run
```

Review the generated binding list. It must contain `CHANNELS`, `PROVISIONING`,
`DELIVERY_QUEUE`, `APP_ATTEST`, and `APNW_ANALYTICS`, and no accidental public data store.

## Release order

1. Apply shared App Attest migrations and deploy its development Worker, then APNW development.
2. Verify `/health`.
3. On a physical development device, generate/attest a key, provision a fresh
   channel, register, publish direct and queued events, replace a token,
   unregister, and close.
4. Confirm reviewed logs contain no capability, key ID, installation ID, token,
   body, or domain identifier.
5. Confirm queue depth drains and the development DLQ remains empty.
6. Confirm key registration reaches Apple's development fraud-assessment
   endpoint and a normal signed `RECEIPT` metric is accepted.
7. Apply shared App Attest production migrations and deploy that Worker, then APNW production.
8. Repeat with a TestFlight build, including the production fraud endpoint.
9. Verify production automatic invocation logs are disabled and custom logs are
   sampled at 10%.

## Edge controls

Keep the application-level 8 KiB stream limit. At the edge, reject unsupported
methods/content types and obviously oversized bodies before Worker execution
where Cloudflare configuration permits. Apply adaptive WAF/rate controls to App
Attest challenge/registration endpoints. Do not use a low global source-IP
limit; carrier NAT and Private Relay can aggregate many real devices.

Application per-channel/per-shard rate controls are abuse isolation, not
capacity ceilings. Queue consumer `max_concurrency` is intentionally unset.

## Monitoring and rollback

Alert on Worker `5xx`, Durable Object overload, APNs configuration categories,
cleanup/delivery circuit activation, repeated DeviceCheck receipt-exchange
errors, queue age/depth, retries, and any DLQ message. See
[observability.md](observability.md).

Rollback by deploying the last known-good version. Channel routing is stable
across code and `LOG_CORRELATION_KEY` rotation. Never roll back to code that
does not support the currently deployed schema version. Queued batches and
Durable Object alarms are idempotent and may be delivered again safely after
rollback.

Rotate an APNs or DeviceCheck key by installing the new key in one environment,
deploying, validating, then revoking the old key. Do not rotate channel
capabilities as part of server-key maintenance.

## Future schema changes

The Channel and Provisioning schemas are both at `v2`. Each Provisioning shard
upgrades automatically on startup. The migration preserves existing challenges
and their expiry times. Version 1 did not track submissions, so the migration
protects all outstanding enrollment challenges until their original expiry.
Keys with eight such challenges may briefly receive `429` on new challenge
requests. Keep rollback builds compatible with schema version 2.

For a future schema change:

1. Update the complete create schema for new Durable Objects.
2. Increment that schema's current version by exactly one.
3. Append a sequential migration from the last deployed version to the new
   version. Never edit or remove a migration after it has shipped.
4. Test both fresh creation and migration from every supported deployed version.
5. Deploy to development first and verify existing objects before production.

Existing Channel objects migrate on first use without allowing an unknown
capability to initialize storage. Fixed Provisioning shards migrate when their
Durable Object instance starts. Each schema step and its version update commit
atomically. A Worker fails closed if it encounters a newer schema or a missing
migration step.

## Capacity acceptance

Prepare a secret, ignored JSON fixture containing at least 5,000 already
App-Attest-provisioned test channels. Each entry contains `appID`,
`channelCapability`, `installationCapability`, `installationID`, a unique
hexadecimal `deviceToken`, and a valid application event. Use a dedicated
nonproduction deployment:

```bash
APNW_LOAD_URL=https://load-apnw.example.com \
APNW_LOAD_FIXTURES=./load-fixtures.local.json \
APNW_LOAD_CONCURRENCY=10000 \
npm run load-test
```

The harness first reconciles one excluded installation per channel outside the
measurement window, then launches two publishes per channel: at least 10,000
concurrent acceptance operations across 5,000 independent Channel Durable
Objects. Exclusion keeps the acceptance test from contacting APNs. It exits
unsuccessfully on any throttle, validation failure, or server error, prints
aggregate latency/throughput only, and never prints fixture secrets. Run
queue/APNs latency saturation separately with an account-owned mock APNs
endpoint in an isolated load deployment; never load-test Apple's production
APNs service.
