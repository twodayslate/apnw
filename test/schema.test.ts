import { removeDeliveryPolicySchema } from "./schema-fixture";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { apps } from "../src/apps";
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
      applySchemaMigrations(state.storage, 5, [
        {
          fromVersion: 4,
          toVersion: 5,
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

    expect(result).toEqual({ probe: "applied", version: 5 });
  });

  it("rolls back schema statements when a future migration fails", async () => {
    const channel = env.CHANNELS.get(
      env.CHANNELS.idFromName(`migration-failure:${crypto.randomUUID()}`),
    );
    await channel.provision("d".repeat(64));

    const result = await runInDurableObject(channel, (_instance, state) => {
      expect(() =>
        applySchemaMigrations(state.storage, 5, [
          {
            fromVersion: 4,
            toVersion: 5,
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

    expect(result).toEqual({ probeTables: 0, version: 4 });
  });
});
