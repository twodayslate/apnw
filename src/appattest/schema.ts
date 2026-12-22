import type { SchemaMigration } from "../storage/schema";

// Increment this value for each shipped schema and append the sequential
// migration to PROVISIONING_SCHEMA_MIGRATIONS.
export const PROVISIONING_SCHEMA_VERSION = 2;

export const PROVISIONING_SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    fromVersion: 1,
    toVersion: 2,
    // v1 can't distinguish a submitted enrollment from a status check. Keep
    // outstanding enrollment challenges for the rest of their original TTL.
    statements: `
      ALTER TABLE challenges ADD COLUMN enrollment_pending INTEGER NOT NULL DEFAULT 0;
      UPDATE challenges SET enrollment_pending = 1
        WHERE purpose = 'key-attestation' AND used_at IS NULL;
    `,
  },
];

export const PROVISIONING_SCHEMA = `
  CREATE TABLE IF NOT EXISTS schema_metadata (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO schema_metadata(singleton, version)
    VALUES (1, ${PROVISIONING_SCHEMA_VERSION});
  CREATE TABLE IF NOT EXISTS challenges (
    challenge_id TEXT PRIMARY KEY,
    challenge TEXT NOT NULL,
    purpose TEXT NOT NULL,
    key_id TEXT NOT NULL,
    binding_digest TEXT,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    enrollment_pending INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS app_attest_keys (
    key_id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    public_key_spki TEXT NOT NULL,
    assertion_counter INTEGER NOT NULL,
    validation_category INTEGER,
    bundle_version TEXT,
    fraud_receipt TEXT NOT NULL,
    fraud_status TEXT NOT NULL,
    fraud_assessed_at INTEGER,
    fraud_attempt_count INTEGER NOT NULL DEFAULT 0,
    fraud_next_attempt_at INTEGER,
    fraud_risk_metric INTEGER,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rate_limits (
    rate_key TEXT PRIMARY KEY,
    window_started_at INTEGER NOT NULL,
    request_count INTEGER NOT NULL
  );
`;
