import type { SchemaMigration } from "../storage/schema";

// Increment this value for each shipped schema and append the sequential
// migration to CHANNEL_SCHEMA_MIGRATIONS.
export const CHANNEL_SCHEMA_VERSION = 6;

export const CHANNEL_SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    fromVersion: 1,
    toVersion: 2,
    statements:
      "ALTER TABLE events ADD COLUMN event_data TEXT NOT NULL DEFAULT '{}';",
  },
  {
    fromVersion: 2,
    toVersion: 3,
    statements: `
      CREATE TABLE private_inbox (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        app_id TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        installation_capability_digest TEXT NOT NULL,
        last_token_version INTEGER NOT NULL DEFAULT 0 CHECK (last_token_version >= 0)
      );
      ALTER TABLE events ADD COLUMN sender_subject TEXT;
    `,
  },
  {
    fromVersion: 3,
    toVersion: 4,
    statements: `
      ALTER TABLE devices ADD COLUMN delivery_policy TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE devices ADD COLUMN policy_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE events ADD COLUMN notification_options TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE events ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
      UPDATE events SET expires_at = created_at + 3600000;
      ALTER TABLE event_deliveries ADD COLUMN next_due_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE delivery_batches ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE IF NOT EXISTS registration_generations (
    installation_id TEXT PRIMARY KEY, last_token_version INTEGER NOT NULL,
    last_policy_revision INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS notification_controls (
    control_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notification_retirements (
    scope TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
    revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(scope, kind, target)
  );
  CREATE INDEX IF NOT EXISTS deliveries_due ON event_deliveries(next_due_at);

      INSERT OR IGNORE INTO registration_generations SELECT installation_id, token_version, policy_revision FROM devices;
      INSERT INTO registration_generations SELECT installation_id, last_token_version, 0 FROM private_inbox WHERE 1
        ON CONFLICT(installation_id) DO UPDATE SET last_token_version = MAX(last_token_version, excluded.last_token_version);
`,
  },
  {
    fromVersion: 4,
    toVersion: 5,
    statements: `
      ALTER TABLE registration_generations ADD COLUMN installation_capability_digest TEXT NOT NULL DEFAULT '';
      ALTER TABLE registration_generations ADD COLUMN delivery_policy TEXT;
      UPDATE registration_generations SET
        installation_capability_digest = devices.installation_capability_digest,
        delivery_policy = devices.delivery_policy
      FROM devices WHERE registration_generations.installation_id = devices.installation_id;
      CREATE INDEX IF NOT EXISTS deliveries_installation_status
        ON event_deliveries(installation_id, status, idempotency_key);
    `,
  },
  {
    fromVersion: 5,
    toVersion: 6,
    statements: `
      CREATE TABLE notification_digest_keys (
        idempotency_key TEXT NOT NULL, digest_key TEXT NOT NULL,
        PRIMARY KEY(idempotency_key, digest_key)
      );
      CREATE INDEX digest_keys_lookup ON notification_digest_keys(digest_key, idempotency_key);
      INSERT OR IGNORE INTO notification_digest_keys
        SELECT e.idempotency_key, k.value FROM events e, json_each(COALESCE(
          json_extract(e.notification_options, '$.coalesce.keys'),
          json_array(json_extract(e.notification_options, '$.coalesce.key'))
        )) k WHERE json_extract(e.notification_options, '$.coalesce.mode') = 'digest' AND k.value IS NOT NULL;
    `,
  },
];

export const CHANNEL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS schema_metadata (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL
  );

  INSERT OR IGNORE INTO schema_metadata(singleton, version)
    VALUES (1, ${CHANNEL_SCHEMA_VERSION});

  CREATE TABLE IF NOT EXISTS private_inbox (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    app_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    installation_capability_digest TEXT NOT NULL,
    last_token_version INTEGER NOT NULL DEFAULT 0 CHECK (last_token_version >= 0)
  );

  CREATE TABLE IF NOT EXISTS devices (
    installation_id TEXT PRIMARY KEY,
    installation_capability_digest TEXT NOT NULL,
    device_token TEXT NOT NULL UNIQUE,
    delivery_policy TEXT NOT NULL DEFAULT '{}',
    policy_revision INTEGER NOT NULL DEFAULT 0,
    token_version INTEGER NOT NULL,
    token_registered_at INTEGER NOT NULL,
    suspect_count INTEGER NOT NULL DEFAULT 0,
    quarantined_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS events (
    idempotency_key TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    request_fingerprint TEXT NOT NULL,
    event_name TEXT NOT NULL,
    event_data TEXT NOT NULL,
    notification_options TEXT NOT NULL DEFAULT '{}',
    expires_at INTEGER NOT NULL DEFAULT 0,
    sender_subject TEXT,
    client_created_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    completed_at INTEGER,
    state TEXT NOT NULL CHECK (
      state IN ('accepted', 'delivering', 'completed')
    ),
    delivery_mode TEXT NOT NULL CHECK (
      delivery_mode IN ('direct', 'queued')
    ),
    device_count INTEGER NOT NULL DEFAULT 0,
    accepted INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    invalid_removed INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS event_deliveries (
    idempotency_key TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    token_version INTEGER NOT NULL,
    batch_id INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (
      status IN ('pending', 'attempting', 'accepted', 'permanent', 'transient', 'unknown')
    ),
    next_due_at INTEGER NOT NULL DEFAULT 0,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (idempotency_key, installation_id)
  );

  CREATE INDEX IF NOT EXISTS event_deliveries_status
    ON event_deliveries(idempotency_key, batch_id, status);

  CREATE TABLE IF NOT EXISTS delivery_batches (
    idempotency_key TEXT NOT NULL,
    batch_id INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (
      state IN ('pending', 'enqueued', 'processing', 'completed')
    ),
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    retry_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (idempotency_key, batch_id)
  );


  CREATE TABLE IF NOT EXISTS registration_generations (
    installation_id TEXT PRIMARY KEY, last_token_version INTEGER NOT NULL,
    last_policy_revision INTEGER NOT NULL DEFAULT 0,
    installation_capability_digest TEXT NOT NULL DEFAULT '', delivery_policy TEXT
  );
  CREATE TABLE IF NOT EXISTS notification_controls (
    control_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notification_retirements (
    scope TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
    revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(scope, kind, target)
  );
  CREATE INDEX IF NOT EXISTS deliveries_due ON event_deliveries(next_due_at);
  CREATE INDEX IF NOT EXISTS deliveries_installation_status
    ON event_deliveries(installation_id, status, idempotency_key);

  CREATE TABLE IF NOT EXISTS notification_digest_keys (
    idempotency_key TEXT NOT NULL, digest_key TEXT NOT NULL,
    PRIMARY KEY(idempotency_key, digest_key)
  );
  CREATE INDEX IF NOT EXISTS digest_keys_lookup
    ON notification_digest_keys(digest_key, idempotency_key);

  CREATE TABLE IF NOT EXISTS channel_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    provisioned_at INTEGER,
    admin_capability_digest TEXT,
    closed_at INTEGER
  );

  INSERT OR IGNORE INTO channel_state(
    singleton, provisioned_at, admin_capability_digest, closed_at
  ) VALUES (1, NULL, NULL, NULL);

  CREATE TABLE IF NOT EXISTS rate_limits (
    operation TEXT PRIMARY KEY,
    window_started_at INTEGER NOT NULL,
    request_count INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS apns_health (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    window_started_at INTEGER NOT NULL,
    request_count INTEGER NOT NULL,
    failure_count INTEGER NOT NULL,
    circuit_open_until INTEGER,
    cleanup_candidate_count INTEGER NOT NULL,
    cleanup_suspended_until INTEGER
  );

  INSERT OR IGNORE INTO apns_health(
    singleton, window_started_at, request_count, failure_count,
    circuit_open_until, cleanup_candidate_count, cleanup_suspended_until
  ) VALUES (1, 0, 0, 0, NULL, 0, NULL);
`;
