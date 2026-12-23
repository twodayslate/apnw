# iOS integration

The Swift notification client, its tests, and its integration guide live in
[app-services-swift](https://github.com/twodayslate/app-services-swift/blob/main/docs/notifications.md).
Use its `AppServices` product for both `APNWProvisioningClient` and the shared
`AppAttestIdentity`. The [HTTP API](api.md) remains defined by this service.

## Recipient policy and notification lifecycle

See the [notification delivery contract](notification-delivery.md) for typed
AppServices APIs, policy acknowledgement/reconciliation, durable publication
identity, bounded summaries, per-installation foreground consumption, extension
fallback privacy, delivered-notification cleanup, and the physical-device
integration checklist. All four interruption levels require app/recipient/system
prerequisites; an urgent publish never grants itself a quiet-hour bypass.
