import { removeDeliveryPolicySchema } from "./schema-fixture";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { apps } from "../src/apps";
import { DEFAULT_POLICY } from "../src/notification";
import {
  CHANNEL_SCHEMA_MIGRATIONS,
  CHANNEL_SCHEMA_VERSION,
} from "../src/channel/schema";
import {
  PROVISIONING_SCHEMA_MIGRATIONS,
  PROVISIONING_SCHEMA_VERSION,
} from "../src/appattest/schema";
import {
  applySchemaMigrations,
  schemaMigrationPath,
} from "../src/storage/schema";

describe("Durable Object schemas", () => {
  it("creates the current schemas", async () => {
    const channel = env.CHANNELS.get(
      env.CHANNELS.idFromName(`schema:${crypto.randomUUID()}`),
    );
    await channel.provision("a".repeat(64));
    const channelVersion = await runInDurableObject(
      channel,
      (_instance, state) =>
        state.storage.sql
          .exec<{
            version: number;
          }>("SELECT version FROM schema_metadata WHERE singleton = 1")
          .one().version,
    );

    const provisioning = env.PROVISIONING.get(
      env.PROVISIONING.idFromName(`schema:${crypto.randomUUID()}`),
    );
    const provisioningVersion = await runInDurableObject(
      provisioning,
      (_instance, state) =>
        state.storage.sql
          .exec<{
            version: number;
          }>("SELECT version FROM schema_metadata WHERE singleton = 1")
          .one().version,
    );

    expect(channelVersion).toBe(CHANNEL_SCHEMA_VERSION);
    expect(provisioningVersion).toBe(2);
  });

  it("preserves live challenges when upgrading a v1 provisioning shard", async () => {
    const shard = env.PROVISIONING.get(
      env.PROVISIONING.idFromName(`migration:${crypto.randomUUID()}`),
    );
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE challenges DROP COLUMN enrollment_pending");
      sql.exec("UPDATE schema_metadata SET version = 1 WHERE singleton = 1");
      const expiresAt = Date.now() + 60_000;
      sql.exec(
        `INSERT INTO challenges(challenge_id, challenge, purpose, key_id, expires_at)
         VALUES ('original', 'proof-challenge', 'key-attestation', 'key', ?),
                ('provision', 'channel-challenge', 'channel-provision', 'key', ?)`,
        expiresAt,
        expiresAt,
      );
      applySchemaMigrations(
        state.storage,
        PROVISIONING_SCHEMA_VERSION,
        PROVISIONING_SCHEMA_MIGRATIONS,
      );
      sql.exec(
        `INSERT INTO challenges(challenge_id, challenge, purpose, key_id, expires_at)
         VALUES ('fresh', 'new-challenge', 'key-attestation', 'key', ?)`,
        expiresAt,
      );
      expect(sql.exec("SELECT version FROM schema_metadata").one()).toEqual({
        version: 2,
      });
      expect(
        sql
          .exec(
            "SELECT challenge, expires_at, enrollment_pending FROM challenges ORDER BY challenge_id",
          )
          .toArray(),
      ).toEqual([
        {
          challenge: "new-challenge",
          expires_at: expiresAt,
          enrollment_pending: 0,
        },
        {
          challenge: "proof-challenge",
          expires_at: expiresAt,
          enrollment_pending: 1,
        },
        {
          challenge: "channel-challenge",
          expires_at: expiresAt,
          enrollment_pending: 0,
        },
      ]);
    });
  });

  it("preserves shared devices, event data, and pending delivery while upgrading schema 2", async () => {
    const channel = env.CHANNELS.get(
      env.CHANNELS.idFromName(`inbox-migration:${crypto.randomUUID()}`),
    );
    await channel.provision("c".repeat(64));
    await channel.registerDevice("installation", "aabbccdd", "d".repeat(64));
    const eventID = crypto.randomUUID();
    await channel.publish({
      app: apps.chain_of_custody!,
      appID: "chain_of_custody",
      event: "support.update",
      dataJSON: '{"record":"opaque"}',
      idempotencyKey: eventID,
      fingerprint: "original",
      clientCreatedAt: Date.now(),
    });
    await runInDurableObject(channel, (_instance, state) => {
      const sql = state.storage.sql;
      removeDeliveryPolicySchema(sql);
      sql.exec("DROP TABLE private_inbox");
      sql.exec("ALTER TABLE events DROP COLUMN sender_subject");
      sql.exec("UPDATE schema_metadata SET version = 2 WHERE singleton = 1");
      applySchemaMigrations(
        state.storage,
        CHANNEL_SCHEMA_VERSION,
        CHANNEL_SCHEMA_MIGRATIONS,
      );
      expect(sql.exec("SELECT version FROM schema_metadata").one()).toEqual({
        version: CHANNEL_SCHEMA_VERSION,
      });
      expect(
        sql
          .exec(
            "SELECT device_token, installation_capability_digest FROM devices",
          )
          .one(),
      ).toEqual({
        device_token: "aabbccdd",
        installation_capability_digest: "d".repeat(64),
      });
      expect(
        sql.exec("SELECT event_data, sender_subject FROM events").one(),
      ).toEqual({ event_data: '{"record":"opaque"}', sender_subject: null });
      expect(sql.exec("SELECT status FROM event_deliveries").one()).toEqual({
        status: "pending",
      });
      expect(
        sql.exec("SELECT COUNT(*) AS count FROM private_inbox").one(),
      ).toEqual({ count: 0 });
    });
  });

  it("retains active owner policies when upgrading schema 4 and leaves removed policies unknown", async () => {
    const channel = env.CHANNELS.get(env.CHANNELS.idFromName(`policy-migration:${crypto.randomUUID()}`));
    await channel.provision("admin");
    await channel.registerDevice("active", "12345678", "owner");
    const policy = { ...DEFAULT_POLICY, enabled: false };
    await channel.updateDeliveryPolicy("active", "owner", 0, policy);
    const rows = await runInDurableObject(channel, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(`
        DROP INDEX deliveries_installation_status;
        DROP TABLE notification_digest_keys;
        ALTER TABLE registration_generations DROP COLUMN installation_capability_digest;
        ALTER TABLE registration_generations DROP COLUMN delivery_policy;
        INSERT INTO registration_generations VALUES ('removed', 4, 2);
        UPDATE schema_metadata SET version = 4;
      `);
      applySchemaMigrations(state.storage, CHANNEL_SCHEMA_VERSION, CHANNEL_SCHEMA_MIGRATIONS);
      return sql.exec("SELECT installation_id, installation_capability_digest, delivery_policy, last_policy_revision FROM registration_generations ORDER BY installation_id").toArray();
    });
    expect(rows).toEqual([
      { installation_id: "active", installation_capability_digest: "owner", delivery_policy: JSON.stringify(policy), last_policy_revision: 1 },
      { installation_id: "removed", installation_capability_digest: "", delivery_policy: null, last_policy_revision: 2 },
    ]);
    await channel.unregisterDevice("active", "owner");
    await channel.registerDevice("active", "12345678", "owner");
    expect(await channel.deliveryPolicy("active", "owner")).toEqual({ ok: true, revision: 2, policy });
    await channel.registerDevice("removed", "87654321", "owner");
    expect(await channel.deliveryPolicy("removed", "owner")).toMatchObject({ revision: 3, policy: { enabled: false } });
    await channel.closeChannel("admin");
  });

  it("backfills legacy digest memberships from schema 5 without changing accepted options", async () => {
    const channel = env.CHANNELS.get(env.CHANNELS.idFromName(`digest-migration:${crypto.randomUUID()}`));
    await channel.provision("admin");
    await channel.registerDevice("installation", "12345678", "owner");
    const legacyID = crypto.randomUUID();
    const options = { coalesce: { key: "record:1", mode: "digest" as const, windowSeconds: 60 } };
    await channel.publish({ app: apps.chain_of_custody, appID: "chain_of_custody", event: "check.request", clientCreatedAt: Date.now(), fingerprint: "original", idempotencyKey: legacyID, options });
    await channel.publish({ app: apps.chain_of_custody, appID: "chain_of_custody", event: "check.request", clientCreatedAt: Date.now(), fingerprint: "plain", idempotencyKey: crypto.randomUUID() });
    const result = await runInDurableObject(channel, (_instance, state) => {
      state.storage.sql.exec("DROP TABLE notification_digest_keys; UPDATE schema_metadata SET version = 5;");
      applySchemaMigrations(state.storage, CHANNEL_SCHEMA_VERSION, CHANNEL_SCHEMA_MIGRATIONS);
      return {
        memberships: state.storage.sql.exec("SELECT * FROM notification_digest_keys").toArray(),
        event: state.storage.sql.exec("SELECT notification_options, request_fingerprint FROM events WHERE idempotency_key = ?", legacyID).one(),
        delivery: state.storage.sql.exec("SELECT status FROM event_deliveries WHERE idempotency_key = ?", legacyID).one(),
      };
    });
    expect(result).toEqual({ memberships: [{ idempotency_key: legacyID, digest_key: "record:1" }], event: { notification_options: JSON.stringify(options), request_fingerprint: "original" }, delivery: { status: "pending" } });
    await channel.closeChannel("admin");
  });

  it("plans only complete sequential migrations", () => {
    const migrations = [
      { fromVersion: 1, toVersion: 2, statements: "SELECT 1;" },
      { fromVersion: 2, toVersion: 3, statements: "SELECT 2;" },
    ] as const;

    expect(schemaMigrationPath(1, 3, migrations)).toEqual(migrations);
    expect(schemaMigrationPath(2, 3, migrations)).toEqual([migrations[1]]);
    expect(schemaMigrationPath(3, 3, migrations)).toEqual([]);
    expect(() => schemaMigrationPath(1, 3, [migrations[1]])).toThrow(
      "Missing schema migration from version 1",
    );
    expect(() => schemaMigrationPath(4, 3, migrations)).toThrow(
      "Database schema is newer than this Worker",
    );
    expect(() =>
      schemaMigrationPath(1, 2, [
        { fromVersion: 2, toVersion: 3, statements: "SELECT 3;" },
      ]),
    ).toThrow("Invalid schema migration registry");
  });

  it("applies a future SQLite migration atomically with its version", async () => {
    const channel = env.CHANNELS.get(
      env.CHANNELS.idFromName(`migration:${crypto.randomUUID()}`),
    );
    await channel.provision("c".repeat(64));

    const result = await runInDurableObject(channel, (_instance, state) => {
      applySchemaMigrations(state.storage, CHANNEL_SCHEMA_VERSION + 1, [
        {
          fromVersion: CHANNEL_SCHEMA_VERSION,
          toVersion: CHANNEL_SCHEMA_VERSION + 1,
          statements:
            "CREATE TABLE migration_probe(value TEXT NOT NULL); INSERT INTO migration_probe(value) VALUES ('applied');",
        },
      ]);
      return {
        probe: state.storage.sql
          .exec<{ value: string }>("SELECT value FROM migration_probe")
          .one().value,
        version: state.storage.sql
          .exec<{
            version: number;
          }>("SELECT version FROM schema_metadata WHERE singleton = 1")
          .one().version,
      };
    });

    expect(result).toEqual({ probe: "applied", version: CHANNEL_SCHEMA_VERSION + 1 });
  });

  it("rolls back schema statements when a future migration fails", async () => {
    const channel = env.CHANNELS.get(
      env.CHANNELS.idFromName(`migration-failure:${crypto.randomUUID()}`),
    );
    await channel.provision("d".repeat(64));

    const result = await runInDurableObject(channel, (_instance, state) => {
      expect(() =>
        applySchemaMigrations(state.storage, CHANNEL_SCHEMA_VERSION + 1, [
          {
            fromVersion: CHANNEL_SCHEMA_VERSION,
            toVersion: CHANNEL_SCHEMA_VERSION + 1,
            statements:
              "CREATE TABLE migration_probe(value TEXT NOT NULL); INSERT INTO table_that_does_not_exist(value) VALUES ('fail');",
          },
        ]),
      ).toThrow();
      return {
        probeTables: state.storage.sql
          .exec<{ count: number }>(
            `SELECT COUNT(*) AS count FROM sqlite_master
             WHERE type = 'table' AND name = 'migration_probe'`,
          )
          .one().count,
        version: state.storage.sql
          .exec<{
            version: number;
          }>("SELECT version FROM schema_metadata WHERE singleton = 1")
          .one().version,
      };
    });

    expect(result).toEqual({ probeTables: 0, version: CHANNEL_SCHEMA_VERSION });
  });
});
