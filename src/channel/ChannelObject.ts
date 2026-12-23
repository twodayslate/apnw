import { DurableObject } from "cloudflare:workers";
import {
  sendNotification,
  type ApnsReason,
  type ApnsResult,
} from "../apns/client";
import {
  DEFAULT_POLICY,
  digestKeys,
  LEVELS,
  logicalKeys,
  policyDecision,
  requirePolicy,
  type Cancellation,
  type DeliveryPolicy,
  type NotificationOptions,
} from "../notification";
import { HttpError } from "../validation";
import { applyPresentationOptions, buildPayload } from "../apns/payload";
import type { AppConfig } from "../apps";
import { constantTimeEqual } from "../auth";
import { parseStoredEventData } from "../event";
import type { Env } from "../types";
import { applySchemaMigrations } from "../storage/schema";
import {
  CHANNEL_SCHEMA,
  CHANNEL_SCHEMA_MIGRATIONS,
  CHANNEL_SCHEMA_VERSION,
} from "./schema";

export const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const DELIVERY_BATCH_SIZE = 100;
const DIRECT_DELIVERY_MAX = 20;
const DELIVERY_OUTBOX_RETRY_MS = 10_000;
export const DELIVERY_PROCESSING_LEASE_MS = 30_000;
export const DELIVERY_ENQUEUED_RECOVERY_MS = 60 * 60 * 1_000;
const REGISTRATION_MUTATIONS_PER_MINUTE = 300;
const PUBLISHES_PER_MINUTE = 30;
const CLOSE_ATTEMPTS_PER_MINUTE = 5;

type MutationFailure =
  | { ok: false; code: "not_found" }
  | { ok: false; code: "rate_limited"; retryAfter: number }
  | { ok: false; code: "idempotency_conflict" }
  | { ok: false; code: "credential_conflict" };

export type ProvisionResult =
  | { ok: true; alreadyProvisioned: boolean }
  | Extract<MutationFailure, { code: "not_found" }>;

export type RegistrationResult =
  | {
      ok: true;
      created: boolean;
      tokenReplaced: boolean;
      registrationDelta: number;
    }
  | MutationFailure;

export type UnregistrationResult =
  | { ok: true; removed: boolean; registrationDelta: number }
  | MutationFailure;

export interface PublishInput {
  app: AppConfig;
  appID: string;
  clientCreatedAt: number;
  dataJSON?: string;
  options?: NotificationOptions;
  event: string;
  excludeInstallationID?: string;
  excludeInstallationCapabilityDigest?: string;
  fingerprint: string;
  idempotencyKey: string;
}

export interface InboxRegistration {
  appID: string;
  adminDigest: string;
  installationID: string;
  installationDigest: string;
  deviceToken: string;
}

interface InboxRow extends Record<string, SqlStorageValue> {
  app_id: string;
  installation_id: string;
  installation_capability_digest: string;
  last_token_version: number;
}

export interface PublishSuccess {
  ok: true;
  eventID: string;
  idempotency: "new" | "duplicate" | "retry";
  mode: "direct" | "queued";
  pendingBatchIDs: number[];
  state: "accepted" | "delivering" | "completed";
  targetCount: number;
}

export type PublishResult = PublishSuccess | MutationFailure;

export type CloseResult =
  | { ok: true; alreadyClosed: boolean }
  | MutationFailure;

export interface DeliveryResult {
  ok: true;
  accepted: number;
  apnsLatencyMaxMs: number;
  apnsLatencyTotalMs: number;
  apnsReason: ApnsReason;
  apnsReasonCounts: Partial<Record<ApnsReason, number>>;
  apnsRequestID?: string;
  apnsStatus: number;
  event?: string;
  failed: number;
  invalidRemoved: number;
  retryable: boolean;
  held?: boolean;
}

interface StateRow extends Record<string, SqlStorageValue> {
  admin_capability_digest: string | null;
  closed_at: number | null;
  provisioned_at: number | null;
}

interface EventRow extends Record<string, SqlStorageValue> {
  delivery_mode: "direct" | "queued";
  device_count: number;
  request_fingerprint: string;
  state: "accepted" | "delivering" | "completed";
}

interface DeliveryRow extends Record<string, SqlStorageValue> {
  installation_id: string;
  token_version: number;
  current_token_version: number | null;
  device_token: string | null;
  token_registered_at: number | null;
  suspect_count: number | null;
  next_due_at: number;
  delivery_policy: string | null;
}

interface CountRow extends Record<string, SqlStorageValue> {
  count: number;
}

export class ChannelObject extends DurableObject<Env> {
  private exclusiveTail: Promise<void> = Promise.resolve();
  private schemaReady: boolean | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  private initializeSchema(): void {
    if (this.prepareExistingSchema()) return;
    const sql = this.ctx.storage.sql;
    sql.exec(CHANNEL_SCHEMA);
    this.assertCurrentSchemaVersion();
    this.schemaReady = true;
  }

  provision(adminCapabilityDigest: string): ProvisionResult {
    this.initializeSchema();
    if (this.inbox()) return { ok: false, code: "not_found" };
    const state = this.state();
    if (state.closed_at !== null) return { ok: false, code: "not_found" };
    if (state.provisioned_at !== null) {
      return constantTimeEqual(
        state.admin_capability_digest ?? "",
        adminCapabilityDigest,
      )
        ? { ok: true, alreadyProvisioned: true }
        : { ok: false, code: "not_found" };
    }
    this.ctx.storage.sql.exec(
      `UPDATE channel_state SET provisioned_at = ?,
        admin_capability_digest = ? WHERE singleton = 1`,
      Date.now(),
      adminCapabilityDigest,
    );
    return { ok: true, alreadyProvisioned: false };
  }

  registerDevice(
    installationID: string,
    deviceToken: string,
    installationCapabilityDigest: string,
  ): Promise<RegistrationResult> {
    return this.withExclusive(() => {
      if (!this.isUsable() || this.inbox())
        return { ok: false, code: "not_found" };
      return this.ctx.storage.transactionSync(() =>
        this.registerDeviceLocked(
          installationID,
          deviceToken,
          installationCapabilityDigest,
        ),
      );
    });
  }

  private registerDeviceLocked(
    installationID: string,
    deviceToken: string,
    installationCapabilityDigest: string,
    initialTokenVersion = 1,
  ): RegistrationResult {
    if (!this.isUsable()) return { ok: false, code: "not_found" };
    const limit = this.takeRateLimit(
      "register",
      REGISTRATION_MUTATIONS_PER_MINUTE,
      60_000,
    );
    if (!limit.allowed) return rateFailure(limit.retryAfter);

    const sql = this.ctx.storage.sql;
    const existing = sql
      .exec<{
        device_token: string;
        installation_capability_digest: string;
        token_version: number;
        policy_revision: number;
        delivery_policy: string;
      }>(
        `SELECT device_token, installation_capability_digest, token_version, policy_revision, delivery_policy
         FROM devices WHERE installation_id = ?`,
        installationID,
      )
      .toArray()[0];
    if (
      existing &&
      existing.installation_capability_digest !== "" &&
      !constantTimeEqual(
        existing.installation_capability_digest,
        installationCapabilityDigest,
      )
    ) {
      return { ok: false, code: "not_found" };
    }
    const tokenOwner = sql
      .exec<{
        installation_id: string;
      }>(
        "SELECT installation_id FROM devices WHERE device_token = ?",
        deviceToken,
      )
      .toArray()[0];
    if (tokenOwner && tokenOwner.installation_id !== installationID) {
      return { ok: false, code: "credential_conflict" };
    }

    const now = Date.now();
    const tokenReplaced = Boolean(
      existing && existing.device_token !== deviceToken,
    );
    const reservation = sql
      .exec<{
        last_token_version: number;
        last_policy_revision: number;
        installation_capability_digest: string;
        delivery_policy: string | null;
      }>(
        "SELECT * FROM registration_generations WHERE installation_id = ?",
        installationID,
      )
      .toArray()[0];
    // Keep the acknowledged policy even when APNs cleanup removed the token.
    // A reservation from another/unknown owner must never grant delivery rights.
    const deliveryPolicy =
      existing?.delivery_policy ??
      (reservation
        ? reservation.delivery_policy !== null &&
          constantTimeEqual(
            reservation.installation_capability_digest,
            installationCapabilityDigest,
          )
          ? reservation.delivery_policy
          : JSON.stringify({ ...DEFAULT_POLICY, enabled: false })
        : "{}");
    const reservedVersion = reservation?.last_token_version ?? 0;
    const policyRevision = existing
      ? existing.policy_revision + (tokenReplaced ? 1 : 0)
      : reservation
        ? reservation.last_policy_revision + 1
        : 0;
    const tokenVersion = existing
      ? existing.token_version + (tokenReplaced ? 1 : 0)
      : Math.max(initialTokenVersion, reservedVersion + 1);
    if (tokenReplaced)
      sql.exec(
        "UPDATE event_deliveries SET status = 'permanent' WHERE installation_id = ? AND status IN ('pending', 'transient')",
        installationID,
      );
    sql.exec(
      `INSERT INTO devices(
        installation_id, installation_capability_digest, device_token,
        token_version, token_registered_at, suspect_count, quarantined_at,
        created_at, updated_at, policy_revision, delivery_policy
      ) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)
      ON CONFLICT(installation_id) DO UPDATE SET
        installation_capability_digest = excluded.installation_capability_digest,
        device_token = excluded.device_token,
        token_version = excluded.token_version,
        policy_revision = excluded.policy_revision,
        delivery_policy = excluded.delivery_policy,
        token_registered_at = CASE
          WHEN devices.device_token <> excluded.device_token
            THEN excluded.token_registered_at
          ELSE devices.token_registered_at
        END,
        suspect_count = CASE
          WHEN devices.device_token <> excluded.device_token
            THEN 0
          ELSE devices.suspect_count
        END,
        quarantined_at = NULL,
        updated_at = excluded.updated_at`,
      installationID,
      installationCapabilityDigest,
      deviceToken,
      tokenVersion,
      now,
      now,
      now,
      policyRevision,
      deliveryPolicy,
    );
    sql.exec(
      `INSERT INTO registration_generations(installation_id, last_token_version, last_policy_revision, installation_capability_digest, delivery_policy)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(installation_id) DO UPDATE SET last_token_version = excluded.last_token_version, last_policy_revision = excluded.last_policy_revision,
        installation_capability_digest = excluded.installation_capability_digest, delivery_policy = excluded.delivery_policy`,
      installationID,
      tokenVersion,
      policyRevision,
      installationCapabilityDigest,
      deliveryPolicy,
    );
    return {
      ok: true,
      created: !existing,
      tokenReplaced,
      registrationDelta: existing ? 0 : 1,
    };
  }

  unregisterDevice(
    installationID: string,
    installationCapabilityDigest: string,
  ): Promise<UnregistrationResult> {
    return this.withExclusive(() =>
      this.ctx.storage.transactionSync(() =>
        this.unregisterDeviceLocked(
          installationID,
          installationCapabilityDigest,
        ),
      ),
    );
  }

  private unregisterDeviceLocked(
    installationID: string,
    installationCapabilityDigest: string,
  ): UnregistrationResult {
    if (!this.isUsable()) return { ok: false, code: "not_found" };
    const limit = this.takeRateLimit(
      "unregister",
      REGISTRATION_MUTATIONS_PER_MINUTE,
      60_000,
    );
    if (!limit.allowed) return rateFailure(limit.retryAfter);
    const existing = this.ctx.storage.sql
      .exec<{ installation_capability_digest: string }>(
        `SELECT installation_capability_digest FROM devices
         WHERE installation_id = ?`,
        installationID,
      )
      .toArray()[0];
    if (!existing) {
      // Do not expose whether a supplied installation identifier exists.
      return { ok: true, removed: false, registrationDelta: 0 };
    }
    if (
      !constantTimeEqual(
        existing.installation_capability_digest,
        installationCapabilityDigest,
      )
    ) {
      return { ok: false, code: "not_found" };
    }
    this.ctx.storage.sql.exec(
      "UPDATE event_deliveries SET status = 'permanent' WHERE installation_id = ? AND status IN ('pending', 'transient')",
      installationID,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM devices WHERE installation_id = ?",
      installationID,
    );
    return { ok: true, removed: true, registrationDelta: -1 };
  }

  publish(input: PublishInput): Promise<PublishResult> {
    return this.withExclusive(() => {
      if (!this.isUsable() || this.inbox())
        return { ok: false, code: "not_found" };
      return this.publishLocked(input);
    });
  }

  // Called only after the HTTP layer verifies the complete App Attest transaction.
  // The installation credential remains reserved even after unregistering a token.
  provisionInbox(
    input: InboxRegistration,
  ): Promise<ProvisionResult | Extract<RegistrationResult, { ok: false }>> {
    return this.withExclusive(() => this.provisionInboxLocked(input));
  }

  private provisionInboxLocked(
    input: InboxRegistration,
  ): ProvisionResult | Extract<RegistrationResult, { ok: false }> {
    this.initializeSchema();
    const state = this.state();
    const inbox = this.inbox();
    if (
      state.closed_at !== null ||
      (state.provisioned_at !== null && !inbox) ||
      (inbox &&
        (inbox.app_id !== input.appID ||
          inbox.installation_id !== input.installationID ||
          !constantTimeEqual(
            inbox.installation_capability_digest,
            input.installationDigest,
          ) ||
          !constantTimeEqual(
            state.admin_capability_digest ?? "",
            input.adminDigest,
          )))
    ) {
      return { ok: false, code: "not_found" };
    }
    const alreadyProvisioned = Boolean(inbox);
    // Roll back initialization if registration fails, including a rate-limit failure.
    let failure: Extract<RegistrationResult, { ok: false }> | undefined;
    try {
      return this.ctx.storage.transactionSync(() => {
        if (!inbox) {
          this.ctx.storage.sql.exec(
            "UPDATE channel_state SET provisioned_at = ?, admin_capability_digest = ? WHERE singleton = 1",
            Date.now(),
            input.adminDigest,
          );
          this.ctx.storage.sql.exec(
            `INSERT INTO private_inbox(singleton, app_id, installation_id, installation_capability_digest)
             VALUES (1, ?, ?, ?)`,
            input.appID,
            input.installationID,
            input.installationDigest,
          );
        }
        const registration = this.registerDeviceLocked(
          input.installationID,
          input.deviceToken,
          input.installationDigest,
          (inbox?.last_token_version ?? 0) + 1,
        );
        if (!registration.ok) {
          failure = registration;
          throw new Error("Inbox registration rejected");
        }
        // The reservation outlives unregistration and APNs cleanup. Never reuse
        // a generation that an earlier delivery snapshot can still reference.
        this.ctx.storage.sql.exec(
          `UPDATE private_inbox SET last_token_version = (
             SELECT token_version FROM devices WHERE installation_id = ?
           ) WHERE singleton = 1`,
          input.installationID,
        );
        return { ok: true as const, alreadyProvisioned };
      });
    } catch (error) {
      if (failure) return failure;
      throw error;
    }
  }

  publishInbox(
    input: PublishInput & { senderSubject: string },
  ): Promise<PublishResult> {
    return this.withExclusive(() => {
      if (!this.isUsable()) return { ok: false, code: "not_found" };
      const inbox = this.inbox();
      if (
        !inbox ||
        inbox.app_id !== input.appID ||
        !this.installationAuthorized(
          inbox.installation_id,
          inbox.installation_capability_digest,
        )
      ) {
        return { ok: false, code: "not_found" };
      }
      return this.publishLocked(input, input.senderSubject);
    });
  }

  private parsePolicy(json: string | null): DeliveryPolicy {
    return !json || json === "{}"
      ? DEFAULT_POLICY
      : requirePolicy(JSON.parse(json));
  }

  deliveryPolicy(
    installationID: string,
    digest: string,
  ): { ok: true; revision: number; policy: DeliveryPolicy } | MutationFailure {
    if (
      !this.isUsable() ||
      !this.installationAuthorized(installationID, digest)
    )
      return { ok: false, code: "not_found" };
    const row = this.ctx.storage.sql
      .exec<{
        delivery_policy: string;
        policy_revision: number;
      }>(
        "SELECT delivery_policy, policy_revision FROM devices WHERE installation_id = ?",
        installationID,
      )
      .one();
    return {
      ok: true,
      revision: row.policy_revision,
      policy: this.parsePolicy(row.delivery_policy),
    };
  }

  updateDeliveryPolicy(
    installationID: string,
    digest: string,
    expectedRevision: number,
    policy: DeliveryPolicy,
  ): Promise<{ ok: true; revision: number } | MutationFailure> {
    return this.withExclusive(() =>
      this.ctx.storage.transactionSync(() => {
        const current = this.deliveryPolicy(installationID, digest);
        if (!current.ok) return current;
        const canonical = JSON.stringify(requirePolicy(policy));
        if (
          current.revision === expectedRevision + 1 &&
          JSON.stringify(current.policy) === canonical
        )
          return { ok: true, revision: current.revision };
        if (current.revision !== expectedRevision)
          return { ok: false, code: "credential_conflict" };
        const limit = this.takeRateLimit(
          "policy",
          REGISTRATION_MUTATIONS_PER_MINUTE,
          60000,
        );
        if (!limit.allowed) return rateFailure(limit.retryAfter);
        this.ctx.storage.sql.exec(
          "UPDATE devices SET delivery_policy = ?, policy_revision = policy_revision + 1 WHERE installation_id = ?",
          canonical,
          installationID,
        );
        this.ctx.storage.sql.exec(
          "UPDATE registration_generations SET last_policy_revision = ?, delivery_policy = ? WHERE installation_id = ?",
          current.revision + 1,
          canonical,
          installationID,
        );
        // Retire opt-outs in SQL instead of materializing an
        // installation's entire backlog. Quiet-hour edits also reset due times.
        for (const level of LEVELS)
          for (const discard of [false, true]) {
            const decision = policyDecision(
              { ...policy, categories: null },
              {
                interruptionLevel: level,
                ...(discard ? { quietHoursHandling: "discard" as const } : {}),
              },
              Date.now(),
            );
            this.ctx.storage.sql.exec(
              `UPDATE event_deliveries SET status = CASE WHEN ? OR (? IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM json_each(?) WHERE value = json_extract(e.notification_options, '$.category')
          )) THEN 'permanent' ELSE 'pending' END, next_due_at = 0
          FROM events e WHERE event_deliveries.idempotency_key = e.idempotency_key
          AND installation_id = ? AND status IN ('pending', 'transient')
          AND COALESCE(json_extract(e.notification_options, '$.interruptionLevel'), 'active') = ?
          AND (COALESCE(json_extract(e.notification_options, '$.quietHoursHandling'), '') = 'discard') = ?`,
              decision.retire ? 1 : 0,
              policy.categories === null ? null : 1,
              JSON.stringify(policy.categories),
              installationID,
              level,
              discard ? 1 : 0,
            );
          }
        // Wake every affected batch after a zone/schedule edit, including edits
        // that make an earlier held time obsolete. Retired rows stay terminal.
        this.ctx.storage.sql.exec(
          `UPDATE delivery_batches SET state = 'pending', next_attempt_at = ? WHERE state <> 'completed' AND idempotency_key IN (SELECT idempotency_key FROM event_deliveries WHERE installation_id = ?)`,
          Date.now(),
          installationID,
        );
        this.ctx.waitUntil(this.scheduleDeliveryRecoveryAlarm());
        return { ok: true, revision: current.revision + 1 };
      }),
    );
  }

  cancelNotifications(input: {
    controlID: string;
    fingerprint: string;
    cancellation: Cancellation;
    installationID?: string;
    installationDigest?: string;
    appID: string;
    senderSubject?: string;
  }): Promise<{ ok: true } | MutationFailure> {
    return this.withExclusive(() =>
      this.ctx.storage.transactionSync(() => {
        if (!this.isUsable()) return { ok: false, code: "not_found" };
        const inbox = this.inbox();
        if (input.installationID) {
          if (
            !this.installationAuthorized(
              input.installationID,
              input.installationDigest ?? "",
            ) ||
            input.cancellation.replacement
          )
            return { ok: false, code: "not_found" };
        } else if (
          inbox
            ? inbox.app_id !== input.appID || !input.senderSubject
            : input.senderSubject !== undefined
        )
          return { ok: false, code: "not_found" };
        this.pruneEvents();
        const scope = input.installationID
          ? JSON.stringify([
              "recipient",
              input.installationID,
              this.ctx.storage.sql
                .exec<{
                  token_version: number;
                }>(
                  "SELECT token_version FROM devices WHERE installation_id = ?",
                  input.installationID,
                )
                .one().token_version,
            ])
          : JSON.stringify([input.senderSubject ?? ""]);
        const controlID = JSON.stringify([scope, input.controlID]);
        const old = this.ctx.storage.sql
          .exec<{
            fingerprint: string;
          }>(
            "SELECT fingerprint FROM notification_controls WHERE control_id = ?",
            controlID,
          )
          .toArray()[0];
        if (old)
          return old.fingerprint === input.fingerprint
            ? { ok: true }
            : { ok: false, code: "idempotency_conflict" };
        const limit = this.takeRateLimit(
          "cancel",
          REGISTRATION_MUTATIONS_PER_MINUTE,
          60000,
        );
        if (!limit.allowed) return rateFailure(limit.retryAfter);
        for (const id of input.cancellation.ids ?? []) {
          if (input.installationID) {
            this.rememberRetirement(scope, "id", id, 0);
            this.ctx.storage.sql.exec(
              `UPDATE event_deliveries SET status = 'permanent' WHERE installation_id = ? AND idempotency_key = ? AND status IN ('pending', 'transient')`,
              input.installationID,
              id,
            );
          } else this.retire(scope, input.senderSubject ?? "", "id", id, 0);
        }
        if (input.cancellation.replacement) {
          const key = input.cancellation.replacement;
          this.retire(
            scope,
            input.senderSubject ?? "",
            "key",
            `replace:${key.key}`,
            key.revision,
          );
        }
        this.ctx.storage.sql.exec(
          "INSERT INTO notification_controls VALUES (?, ?, ?)",
          controlID,
          input.fingerprint,
          Date.now(),
        );
        this.ctx.waitUntil(this.scheduleDeliveryRecoveryAlarm());
        return { ok: true };
      }),
    );
  }

  private retirementRevision(
    scope: string,
    kind: string,
    target: string,
  ): number | undefined {
    return this.ctx.storage.sql
      .exec<{
        revision: number;
      }>(
        "SELECT revision FROM notification_retirements WHERE scope = ? AND kind = ? AND target = ?",
        scope,
        kind,
        target,
      )
      .toArray()[0]?.revision;
  }

  private rememberRetirement(
    scope: string,
    kind: string,
    target: string,
    revision: number,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO notification_retirements VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope, kind, target) DO UPDATE SET revision = MAX(revision, excluded.revision), created_at = excluded.created_at`,
      scope,
      kind,
      target,
      revision,
      Date.now(),
    );
  }

  private retire(
    scope: string,
    subject: string,
    kind: string,
    target: string,
    revision: number,
  ): void {
    this.rememberRetirement(scope, kind, target, revision);
    const sql = this.ctx.storage.sql;
    if (kind === "id") {
      sql.exec(
        `UPDATE event_deliveries SET status = 'permanent' WHERE status IN ('pending', 'transient') AND idempotency_key IN
        (SELECT idempotency_key FROM events WHERE idempotency_key = ? AND COALESCE(sender_subject, '') = ?)`,
        target,
        subject,
      );
    } else {
      const path = target.startsWith("replace:")
        ? "$.replacement"
        : "$.coalesce";
      const key = target.slice(target.indexOf(":") + 1);
      sql.exec(
        `UPDATE event_deliveries SET status = 'permanent' WHERE status IN ('pending', 'transient') AND idempotency_key IN
        (SELECT idempotency_key FROM events WHERE COALESCE(sender_subject, '') = ?
         AND json_extract(notification_options, ?) = ? AND json_extract(notification_options, ?) <= ?)`,
        subject,
        `${path}.key`,
        key,
        `${path}.revision`,
        revision,
      );
    }
  }

  alarm(): Promise<void> {
    return this.withExclusive(() => this.alarmLocked());
  }

  private async alarmLocked(): Promise<void> {
    if (!this.prepareExistingSchema()) return;
    this.pruneEvents();
    const staleProcessingCutoff = Date.now() - DELIVERY_PROCESSING_LEASE_MS;
    const staleEnqueuedCutoff = Date.now() - DELIVERY_ENQUEUED_RECOVERY_MS;
    const recoverable = this.ctx.storage.sql
      .exec<{
        app_id: string;
        batch_id: number;
        idempotency_key: string;
      }>(
        `SELECT e.app_id, b.idempotency_key, b.batch_id
         FROM delivery_batches b
         JOIN events e ON e.idempotency_key = b.idempotency_key
         WHERE (b.state = 'pending' AND b.next_attempt_at <= ?)
           OR (b.state = 'processing' AND b.updated_at <= ?)
           OR (b.state = 'enqueued' AND b.updated_at <= ?)
         ORDER BY b.next_attempt_at, b.idempotency_key, b.batch_id LIMIT 100`,
        Date.now(),
        staleProcessingCutoff,
        staleEnqueuedCutoff,
      )
      .toArray();
    for (let offset = 0; offset < recoverable.length; offset += 100) {
      const group = recoverable.slice(offset, offset + 100);
      await this.env.DELIVERY_QUEUE.sendBatch(
        group.map((row) => ({
          body: {
            appID: row.app_id,
            channelID: this.ctx.id.toString(),
            eventID: row.idempotency_key,
            batchID: row.batch_id,
          },
        })),
      );
      for (const row of group) {
        this.ctx.storage.sql.exec(
          `UPDATE delivery_batches SET state = 'enqueued', updated_at = ?
           WHERE idempotency_key = ? AND batch_id = ?
             AND (
               state = 'pending'
               OR (state = 'processing' AND updated_at <= ?)
               OR (state = 'enqueued' AND updated_at <= ?)
             )`,
          Date.now(),
          row.idempotency_key,
          row.batch_id,
          staleProcessingCutoff,
          staleEnqueuedCutoff,
        );
        this.ctx.storage.sql.exec(
          `UPDATE events SET state = 'delivering'
           WHERE idempotency_key = ? AND state = 'accepted'`,
          row.idempotency_key,
        );
      }
    }
    await this.scheduleDeliveryRecoveryAlarm();
  }

  markEnqueued(eventID: string, batchIDs: number[]): void {
    if (!this.prepareExistingSchema()) return;
    // Zero is reserved for batches that delivery/policy reconciliation has
    // not scheduled yet. A late producer acknowledgment must not replace a
    // persisted schedule, including one that is already due.
    for (const batchID of batchIDs) {
      this.ctx.storage.sql.exec(
        `UPDATE delivery_batches SET state = 'enqueued', updated_at = ?
         WHERE idempotency_key = ? AND batch_id = ?
           AND state IN ('pending', 'enqueued') AND next_attempt_at = 0`,
        Date.now(),
        eventID,
        batchID,
      );
    }
    this.ctx.storage.sql.exec(
      `UPDATE events SET state = 'delivering'
       WHERE idempotency_key = ? AND state = 'accepted'`,
      eventID,
    );
  }

  deliverBatch(
    eventID: string,
    batchID: number,
    app: AppConfig,
  ): Promise<DeliveryResult> {
    return this.withExclusive(() =>
      this.deliverBatchLocked(eventID, batchID, app),
    );
  }

  closeChannel(adminCapabilityDigest: string): Promise<CloseResult> {
    return this.withExclusive(() =>
      this.closeChannelLocked(adminCapabilityDigest),
    );
  }

  private closeChannelLocked(adminCapabilityDigest: string): CloseResult {
    const state = this.state();
    if (
      state.provisioned_at === null ||
      !constantTimeEqual(
        state.admin_capability_digest ?? "",
        adminCapabilityDigest,
      )
    ) {
      return { ok: false, code: "not_found" };
    }
    if (state.closed_at !== null) return { ok: true, alreadyClosed: true };
    const limit = this.takeRateLimit(
      "close",
      CLOSE_ATTEMPTS_PER_MINUTE,
      60_000,
    );
    if (!limit.allowed) return rateFailure(limit.retryAfter);
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM event_deliveries");
    sql.exec("DELETE FROM delivery_batches");
    sql.exec("DELETE FROM notification_digest_keys");
    sql.exec("DELETE FROM events");
    sql.exec("DELETE FROM devices");
    sql.exec("DELETE FROM notification_controls");
    sql.exec("DELETE FROM notification_retirements");
    sql.exec("DELETE FROM registration_generations");
    sql.exec(
      "UPDATE channel_state SET closed_at = ? WHERE singleton = 1",
      Date.now(),
    );
    this.ctx.waitUntil(this.ctx.storage.deleteAlarm());
    return { ok: true, alreadyClosed: false };
  }

  private publishLocked(
    input: PublishInput,
    senderSubject?: string,
  ): PublishResult {
    return this.ctx.storage.transactionSync(() =>
      this.publishTransaction(input, senderSubject),
    );
  }

  private publishTransaction(
    input: PublishInput,
    senderSubject?: string,
  ): PublishResult {
    if (!this.isUsable()) return { ok: false, code: "not_found" };
    const limit = this.takeRateLimit("publish", PUBLISHES_PER_MINUTE, 60_000);
    if (!limit.allowed) return rateFailure(limit.retryAfter);
    if (
      input.excludeInstallationID &&
      !this.installationAuthorized(
        input.excludeInstallationID,
        input.excludeInstallationCapabilityDigest ?? "",
      )
    ) {
      return { ok: false, code: "not_found" };
    }
    this.pruneEvents();
    const sql = this.ctx.storage.sql;
    const existing = sql
      .exec<EventRow>(
        `SELECT request_fingerprint, delivery_mode, state, device_count
         FROM events
         WHERE idempotency_key = ?`,
        input.idempotencyKey,
      )
      .toArray()[0];
    if (
      existing &&
      (existing.request_fingerprint !== input.fingerprint ||
        this.ctx.storage.sql
          .exec<{
            sender_subject: string | null;
          }>(
            "SELECT sender_subject FROM events WHERE idempotency_key = ?",
            input.idempotencyKey,
          )
          .one().sender_subject !== (senderSubject ?? null))
    ) {
      return { ok: false, code: "idempotency_conflict" };
    }
    if (existing) {
      return {
        ok: true,
        eventID: input.idempotencyKey,
        idempotency: existing.state === "completed" ? "duplicate" : "retry",
        mode: existing.delivery_mode,
        pendingBatchIDs: this.pendingBatchIDs(input.idempotencyKey),
        state: existing.state,
        targetCount: existing.device_count,
      };
    }

    const now = Date.now();
    const options = input.options ?? {};
    if (options.supersedes?.includes(input.idempotencyKey))
      throw new HttpError(
        400,
        "invalid_request",
        "A notification cannot supersede itself",
      );
    const expiresAt = options.expiresAt
      ? Date.parse(options.expiresAt)
      : now + 3600000;
    if (options.expiresAt && expiresAt > input.clientCreatedAt + 72 * 3600000)
      throw new HttpError(
        400,
        "invalid_request",
        "Expiration exceeds retry horizon",
      );
    const scope = JSON.stringify([senderSubject ?? ""]);
    let retired =
      this.retirementRevision(scope, "id", input.idempotencyKey) !== undefined;
    for (const key of logicalKeys(options)) {
      const head = this.retirementRevision(scope, "key", key.key);
      if (head !== undefined && head >= key.revision) retired = true;
    }
    // A stale publish never executes its supersession side effects.
    if (!retired) {
      for (const id of options.supersedes ?? [])
        this.retire(scope, senderSubject ?? "", "id", id, 0);
      for (const key of logicalKeys(options))
        this.retire(scope, senderSubject ?? "", "key", key.key, key.revision);
    }
    sql.exec(
      `INSERT INTO events(
        idempotency_key, app_id, request_fingerprint, event_name, event_data,
        client_created_at, created_at, sender_subject, notification_options, expires_at, state, delivery_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', 'direct')`,
      input.idempotencyKey,
      input.appID,
      input.fingerprint,
      input.event,
      input.dataJSON ?? "{}",
      input.clientCreatedAt,
      now,
      senderSubject ?? null,
      JSON.stringify(options),
      expiresAt,
    );
    for (const key of digestKeys(options))
      sql.exec(
        "INSERT INTO notification_digest_keys(idempotency_key, digest_key) VALUES (?, ?)",
        input.idempotencyKey,
        key,
      );
    const installations = input.excludeInstallationID
      ? sql
          .exec<{
            installation_id: string;
            token_version: number;
            delivery_policy: string;
          }>(
            `SELECT installation_id, token_version, delivery_policy FROM devices
             WHERE installation_id <> ? AND quarantined_at IS NULL
             ORDER BY installation_id`,
            input.excludeInstallationID,
          )
          .toArray()
      : sql
          .exec<{
            installation_id: string;
            token_version: number;
            delivery_policy: string;
          }>(
            `SELECT installation_id, token_version, delivery_policy FROM devices
             WHERE quarantined_at IS NULL ORDER BY installation_id`,
          )
          .toArray();
    for (let index = 0; index < installations.length; index += 1) {
      const installation = installations[index];
      if (!installation) continue;
      const policy = this.parsePolicy(installation.delivery_policy);
      const decision = policyDecision(policy, options, now);
      const consumed =
        this.retirementRevision(
          JSON.stringify([
            "recipient",
            installation.installation_id,
            installation.token_version,
          ]),
          "id",
          input.idempotencyKey,
        ) !== undefined;
      const due = Math.min(
        expiresAt,
        Math.max(
          decision.due,
          now + (options.coalesce?.windowSeconds ?? 0) * 1000,
        ),
      );
      sql.exec(
        `INSERT INTO event_deliveries(
          idempotency_key, installation_id, token_version, batch_id,
          status, updated_at, next_due_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        input.idempotencyKey,
        installation.installation_id,
        installation.token_version,
        Math.floor(index / DELIVERY_BATCH_SIZE),
        retired || consumed || decision.retire || expiresAt <= now
          ? "permanent"
          : "pending",
        now,
        due,
      );
    }
    const batchCount = Math.ceil(installations.length / DELIVERY_BATCH_SIZE);
    for (let batchID = 0; batchID < batchCount; batchID += 1) {
      sql.exec(
        `INSERT INTO delivery_batches(
          idempotency_key, batch_id, state, updated_at
        ) VALUES (?, ?, 'pending', ?)`,
        input.idempotencyKey,
        batchID,
        now,
      );
    }
    const mode =
      installations.length <= DIRECT_DELIVERY_MAX ? "direct" : "queued";
    sql.exec(
      `UPDATE events SET device_count = ?, delivery_mode = ?,
        state = CASE WHEN ? = 0 THEN 'completed' ELSE 'accepted' END,
        completed_at = CASE WHEN ? = 0 THEN ? ELSE NULL END
       WHERE idempotency_key = ?`,
      installations.length,
      mode,
      installations.length,
      installations.length,
      now,
      input.idempotencyKey,
    );
    this.ctx.waitUntil(this.scheduleDeliveryRecoveryAlarm());
    return {
      ok: true,
      eventID: input.idempotencyKey,
      idempotency: "new",
      mode,
      pendingBatchIDs: Array.from({ length: batchCount }, (_, index) => index),
      state: installations.length === 0 ? "completed" : "accepted",
      targetCount: installations.length,
    };
  }

  private prepareNotification(
    eventID: string,
    installationID: string,
    app: AppConfig,
  ):
    | {
        delivery: DeliveryRow;
        payload: ReturnType<typeof buildPayload>;
        members: { id: string; expiresAt: number }[];
        expiresAt: number;
        options: NotificationOptions;
        collapseKey: string;
        configuredOptions: NotificationOptions;
      }
    | undefined {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<
        DeliveryRow & {
          notification_options: string;
          expires_at: number;
          event_name: string;
          event_data: string;
          created_at: number;
          sender_subject: string | null;
        }
      >(
        `SELECT d.*, v.token_version AS current_token_version, v.device_token, v.token_registered_at, v.suspect_count, v.delivery_policy,
       e.notification_options, e.expires_at, e.event_name, e.event_data, e.created_at, e.sender_subject
       FROM event_deliveries d JOIN events e USING(idempotency_key) LEFT JOIN devices v USING(installation_id)
       WHERE d.idempotency_key = ? AND d.installation_id = ? AND d.status IN ('pending', 'transient')`,
        eventID,
        installationID,
      )
      .toArray()[0];
    if (!row) return undefined;
    const now = Date.now();
    const options: NotificationOptions = JSON.parse(row.notification_options);
    const policy = this.parsePolicy(row.delivery_policy);
    const configured = { ...options };
    if (
      (configured.interruptionLevel === "critical" &&
        !app.notificationCapabilities?.criticalAlerts) ||
      (configured.interruptionLevel === "time-sensitive" &&
        !app.notificationCapabilities?.timeSensitive)
    ) {
      configured.interruptionLevel = "active";
      if (typeof configured.sound === "object") configured.sound = "default";
    }
    const decision = policyDecision(policy, configured, now);
    if (
      !row.device_token ||
      row.current_token_version !== row.token_version ||
      row.expires_at <= now ||
      decision.retire
    ) {
      sql.exec(
        "UPDATE event_deliveries SET status = 'permanent', updated_at = ? WHERE idempotency_key = ? AND installation_id = ?",
        now,
        eventID,
        installationID,
      );
      return undefined;
    }
    const due = Math.min(
      row.expires_at,
      Math.max(
        decision.due,
        row.created_at + (options.coalesce?.windowSeconds ?? 0) * 1000,
      ),
    );
    if (due > now) {
      sql.exec(
        "UPDATE event_deliveries SET next_due_at = ? WHERE idempotency_key = ? AND installation_id = ?",
        due,
        eventID,
        installationID,
      );
      return undefined;
    }
    const expirations = new Map([[eventID, row.expires_at]]);
    const references = [{ id: eventID, event: row.event_name }];
    let selectedDigestKey: string | undefined;
    // A notification can join several groups, but one delivery row is claimed
    // only once. Prefer the leader's first key with eligible compatible peers.
    for (const key of digestKeys(options)) {
      const candidates = sql
        .exec<{
          idempotency_key: string;
          event_name: string;
          notification_options: string;
          expires_at: number;
          created_at: number;
        }>(
          `SELECT d.idempotency_key, e.event_name, e.notification_options, e.expires_at, e.created_at
         FROM notification_digest_keys k JOIN events e USING(idempotency_key)
         JOIN event_deliveries d USING(idempotency_key) JOIN events leader ON leader.idempotency_key = ?
         WHERE k.digest_key = ? AND d.installation_id = ? AND d.token_version = ?
         AND d.idempotency_key <> leader.idempotency_key AND d.status IN ('pending', 'transient')
         AND COALESCE(e.sender_subject, '') = COALESCE(leader.sender_subject, '')
         AND e.expires_at > ? AND e.created_at + json_extract(e.notification_options, '$.coalesce.windowSeconds') * 1000 <= ?
         AND json_extract(e.notification_options, '$.category') IS json_extract(leader.notification_options, '$.category')
         AND json_extract(e.notification_options, '$.threadID') IS json_extract(leader.notification_options, '$.threadID')
         AND json_extract(e.notification_options, '$.interruptionLevel') IS json_extract(leader.notification_options, '$.interruptionLevel')
         AND json_extract(e.notification_options, '$.sound') IS json_extract(leader.notification_options, '$.sound')
         AND json_extract(e.notification_options, '$.quietHoursHandling') IS json_extract(leader.notification_options, '$.quietHoursHandling')
         AND json_extract(e.notification_options, '$.transportPriority') IS json_extract(leader.notification_options, '$.transportPriority')
         ORDER BY e.created_at, e.idempotency_key LIMIT 15`,
          eventID,
          key,
          installationID,
          row.token_version,
          now,
          now,
        )
        .toArray();
      const grouping = (o: NotificationOptions) =>
        JSON.stringify([
          o.category,
          o.threadID,
          o.interruptionLevel,
          o.sound,
          o.quietHoursHandling,
          o.transportPriority,
        ]);
      for (const candidate of candidates) {
        const other: NotificationOptions = JSON.parse(
          candidate.notification_options,
        );
        const d = policyDecision(policy, other, now);
        if (
          candidate.expires_at <= now ||
          d.retire ||
          d.due > now ||
          candidate.created_at + (other.coalesce?.windowSeconds ?? 0) * 1000 >
            now ||
          grouping(other) !== grouping(options)
        )
          continue;
        references.push({
          id: candidate.idempotency_key,
          event: candidate.event_name,
        });
        expirations.set(candidate.idempotency_key, candidate.expires_at);
      }
      if (references.length > 1) {
        selectedDigestKey = key;
        break;
      }
    }
    const effective = { ...configured, interruptionLevel: decision.level };
    if (decision.level !== "critical" && typeof effective.sound === "object")
      effective.sound = "default";
    let payload: ReturnType<typeof buildPayload>;
    for (;;) {
      try {
        payload = buildPayload(
          app,
          row.event_name,
          references.length > 1 ? {} : parseStoredEventData(row.event_data),
          effective,
          {
            notificationID: eventID,
            ...(references.length > 1
              ? {
                  summary: {
                    version: 1 as const,
                    key: selectedDigestKey,
                    events: references,
                  },
                }
              : {}),
          },
        );
        break;
      } catch (error) {
        if (!(error instanceof HttpError) || error.code !== "payload_too_large")
          throw error;
        // Split a digest to fit the final envelope; excluded members stay pending.
        if (references.length > 1) {
          references.pop();
          continue;
        }
        // Older accepted payloads or changed fallback text may no longer fit.
        // This is deterministic, so retire the row instead of retrying it.
        sql.exec(
          "UPDATE event_deliveries SET status = 'permanent', updated_at = ? WHERE idempotency_key = ? AND installation_id = ?",
          now,
          eventID,
          installationID,
        );
        return undefined;
      }
    }
    const expiresAt = Math.min(
      ...references.map((ref) => expirations.get(ref.id)!),
    );
    for (const ref of references)
      sql.exec(
        `UPDATE event_deliveries SET status = 'attempting', attempt_count = attempt_count + 1, updated_at = ? WHERE idempotency_key = ? AND installation_id = ?`,
        now,
        ref.id,
        installationID,
      );
    // A summary must not inherit one member's replacement identity: replacing
    // that member later would also collapse the other accepted members.
    const collapseKey = JSON.stringify([
      this.ctx.id.toString(),
      row.sender_subject ?? "",
      references.length > 1
        ? eventID
        : options.replacement
          ? `replace:${options.replacement.key}`
          : options.coalesce?.mode === "latest"
            ? `latest:${options.coalesce.key}`
            : eventID,
    ]);
    return {
      delivery: row,
      payload,
      members: references.map((ref) => ({
        id: ref.id,
        expiresAt: expirations.get(ref.id)!,
      })),
      expiresAt,
      options,
      collapseKey,
      configuredOptions: configured,
    };
  }

  private async deliverBatchLocked(
    eventID: string,
    batchID: number,
    app: AppConfig,
  ): Promise<DeliveryResult> {
    const empty = (): DeliveryResult => ({
      ok: true,
      accepted: 0,
      apnsLatencyMaxMs: 0,
      apnsLatencyTotalMs: 0,
      apnsReason: "none",
      apnsReasonCounts: {},
      apnsStatus: 200,
      failed: 0,
      invalidRemoved: 0,
      retryable: false,
    });
    if (!this.isUsable()) return empty();
    const batch = this.ctx.storage.sql
      .exec<{ state: string }>(
        `SELECT state FROM delivery_batches
         WHERE idempotency_key = ? AND batch_id = ?`,
        eventID,
        batchID,
      )
      .toArray()[0];
    if (!batch || batch.state === "completed") return empty();
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const ambiguousCount =
      sql
        .exec<CountRow>(
          `SELECT COUNT(*) AS count FROM event_deliveries
           WHERE idempotency_key = ? AND batch_id = ?
             AND status = 'attempting'`,
          eventID,
          batchID,
        )
        .one()?.count ?? 0;
    sql.exec(
      `UPDATE event_deliveries SET status = 'unknown', updated_at = ?
       WHERE idempotency_key = ? AND batch_id = ? AND status = 'attempting'`,
      now,
      eventID,
      batchID,
    );
    sql.exec(
      `UPDATE delivery_batches SET state = 'processing', updated_at = ?
       WHERE idempotency_key = ? AND batch_id = ?`,
      now,
      eventID,
      batchID,
    );
    const deliveries = sql
      .exec<DeliveryRow>(
        `SELECT d.installation_id, d.token_version,
          v.token_version AS current_token_version, v.device_token,
          v.token_registered_at, v.suspect_count, v.delivery_policy, d.next_due_at
         FROM event_deliveries d
         LEFT JOIN devices v ON v.installation_id = d.installation_id
         WHERE d.idempotency_key = ? AND d.batch_id = ?
           AND d.status IN ('pending', 'transient')`,
        eventID,
        batchID,
      )
      .toArray();
    const event = sql
      .exec<{
        event_data: string;
        event_name: string;
      }>(
        "SELECT event_name, event_data FROM events WHERE idempotency_key = ?",
        eventID,
      )
      .toArray()[0];
    if (!event) return empty();

    let accepted = 0;
    let failed = ambiguousCount;
    let invalidRemoved = 0;
    let retryable = false;
    let apnsLatencyTotalMs = 0;
    let apnsLatencyMaxMs = 0;
    let apnsReason: ApnsReason = "none";
    let apnsStatus = 200;
    let apnsRequestID: string | undefined;
    const apnsReasonCounts: Partial<Record<ApnsReason, number>> = {};

    for (let offset = 0; offset < deliveries.length; offset += 6) {
      const group = deliveries.slice(offset, offset + 6);
      const sendable = group
        .map((delivery) =>
          this.prepareNotification(eventID, delivery.installation_id, app),
        )
        .filter(
          (value): value is NonNullable<typeof value> => value !== undefined,
        );

      const results = await Promise.all(
        sendable.map(async (prepared) => {
          const delivery = prepared.delivery;
          if (this.circuitOpen()) return circuitOpenResult();
          const result = await sendNotification(
            this.env,
            app,
            delivery.device_token ?? "",
            prepared.payload,
            eventID,
            fetch,
            {
              expiresAt: prepared.expiresAt,
              priority: prepared.options.transportPriority ?? 10,
              collapseKey: prepared.collapseKey,
              beforeSubmit: () => {
                const current = sql
                  .exec<{
                    token_version: number;
                    delivery_policy: string;
                  }>(
                    "SELECT token_version, delivery_policy FROM devices WHERE installation_id = ?",
                    delivery.installation_id,
                  )
                  .toArray()[0];
                if (
                  !current ||
                  current.token_version !== delivery.token_version
                )
                  return { retire: true, due: Date.now() };
                const decision = policyDecision(
                  this.parsePolicy(current.delivery_policy),
                  prepared.configuredOptions,
                  Date.now(),
                );
                applyPresentationOptions(prepared.payload, {
                  ...prepared.configuredOptions,
                  interruptionLevel: decision.level,
                });
                return decision;
              },
            },
          );
          if (
            !["expired", "policy_retired", "policy_deferred"].includes(
              result.reason,
            )
          )
            this.recordApnsHealth(result);
          return result;
        }),
      );
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        const prepared = sendable[index];
        if (!result || !prepared) continue;
        const delivery = prepared.delivery;
        const completedAt = Date.now();
        for (const { id: member, expiresAt } of prepared.members) {
          // A local expiry means the summary was not submitted. Only its
          // expired members retire; live members can be grouped again.
          const restoreLiveMember =
            result.reason === "expired" && expiresAt > completedAt;
          sql.exec(
            `UPDATE event_deliveries SET status = ?, updated_at = ?, next_due_at = ? WHERE idempotency_key = ? AND installation_id = ?`,
            restoreLiveMember || result.deferredUntil !== undefined
              ? "pending"
              : result.accepted
                ? "accepted"
                : result.ambiguous
                  ? "unknown"
                  : result.retryable
                    ? "transient"
                    : "permanent",
            completedAt,
            result.deferredUntil ?? 0,
            member,
            delivery.installation_id,
          );
          if (member !== eventID) {
            if (restoreLiveMember)
              sql.exec(
                `UPDATE delivery_batches SET state = 'pending', next_attempt_at = ?, updated_at = ?
                 WHERE idempotency_key = ? AND batch_id = (
                   SELECT batch_id FROM event_deliveries WHERE idempotency_key = ? AND installation_id = ?
                 )`,
                completedAt,
                completedAt,
                member,
                member,
                delivery.installation_id,
              );
            sql.exec(
              `UPDATE delivery_batches SET state = 'completed' WHERE idempotency_key = ? AND NOT EXISTS (
              SELECT 1 FROM event_deliveries d WHERE d.idempotency_key = delivery_batches.idempotency_key AND d.batch_id = delivery_batches.batch_id AND d.status IN ('pending', 'transient', 'attempting'))`,
              member,
            );
            this.refreshEventState(member, 0);
          }
        }
        apnsLatencyTotalMs += result.latencyMs;
        apnsLatencyMaxMs = Math.max(apnsLatencyMaxMs, result.latencyMs);
        if (result.requestID) apnsRequestID = result.requestID;
        if (result.accepted) {
          accepted += 1;
          continue;
        }
        if (result.deferredUntil !== undefined) continue;
        if (apnsReason === "none") {
          apnsReason = result.reason;
          apnsStatus = result.status;
        }
        apnsReasonCounts[result.reason] =
          (apnsReasonCounts[result.reason] ?? 0) + 1;
        retryable ||= result.retryable;
        if (!result.retryable) failed += 1;
        if (this.applySafeCleanup(delivery, result)) invalidRemoved += 1;
      }
    }

    const pendingDue = sql
      .exec<{
        due: number | null;
      }>(
        "SELECT MIN(next_due_at) AS due FROM event_deliveries WHERE idempotency_key = ? AND batch_id = ? AND status IN ('pending', 'transient')",
        eventID,
        batchID,
      )
      .one().due;
    const held = pendingDue !== null && !retryable;
    sql.exec(
      `UPDATE delivery_batches SET state = ?, retry_count = retry_count + ?,
       next_attempt_at = ?, updated_at = ? WHERE idempotency_key = ? AND batch_id = ?`,
      retryable ? "enqueued" : held ? "pending" : "completed",
      retryable ? 1 : 0,
      pendingDue === null ? 0 : Math.max(Date.now(), pendingDue),
      Date.now(),
      eventID,
      batchID,
    );
    this.refreshEventState(eventID, invalidRemoved);
    this.ctx.waitUntil(this.scheduleDeliveryRecoveryAlarm());
    return {
      ok: true,
      accepted,
      apnsLatencyMaxMs,
      apnsLatencyTotalMs,
      apnsReason,
      apnsReasonCounts,
      ...(apnsRequestID ? { apnsRequestID } : {}),
      apnsStatus,
      event: event.event_name,
      held,
      failed,
      invalidRemoved,
      retryable,
    };
  }

  private applySafeCleanup(delivery: DeliveryRow, result: ApnsResult): boolean {
    if (
      !delivery.device_token ||
      delivery.current_token_version !== delivery.token_version
    ) {
      return false;
    }
    const sql = this.ctx.storage.sql;
    if (result.cleanup === "unregistered") {
      if (this.cleanupCircuitOpen()) return false;
      if (
        result.invalidationTimestamp === undefined ||
        delivery.token_registered_at === null ||
        delivery.token_registered_at > result.invalidationTimestamp
      ) {
        return false;
      }
      const cursor = sql.exec(
        `DELETE FROM devices WHERE installation_id = ? AND device_token = ?
          AND token_version = ? AND token_registered_at <= ?`,
        delivery.installation_id,
        delivery.device_token,
        delivery.token_version,
        result.invalidationTimestamp,
      );
      return cursor.rowsWritten === 1;
    }
    if (result.cleanup === "suspect") {
      const suspectCount = delivery.suspect_count ?? 0;
      if (suspectCount >= 1) {
        if (this.cleanupCircuitOpen()) return false;
        const cursor = sql.exec(
          `DELETE FROM devices WHERE installation_id = ? AND device_token = ?
            AND token_version = ? AND suspect_count >= 1`,
          delivery.installation_id,
          delivery.device_token,
          delivery.token_version,
        );
        return cursor.rowsWritten === 1;
      }
      sql.exec(
        `UPDATE devices SET suspect_count = 1, quarantined_at = ?,
          updated_at = ? WHERE installation_id = ? AND device_token = ?
          AND token_version = ?`,
        Date.now(),
        Date.now(),
        delivery.installation_id,
        delivery.device_token,
        delivery.token_version,
      );
    }
    return false;
  }

  private recordApnsHealth(result: ApnsResult): void {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const circuit = this.circuitConfiguration();
    const row = sql
      .exec<{
        circuit_open_until: number | null;
        cleanup_suspended_until: number | null;
        window_started_at: number;
        request_count: number;
        failure_count: number;
        cleanup_candidate_count: number;
      }>(
        `SELECT window_started_at, request_count, failure_count,
          cleanup_candidate_count, circuit_open_until,
          cleanup_suspended_until
         FROM apns_health WHERE singleton = 1`,
      )
      .one();
    const reset = !row || now - row.window_started_at >= circuit.windowMs;
    const requestCount = (reset ? 0 : row.request_count) + 1;
    const upstreamFailure =
      result.configurationFailure ||
      result.retryable ||
      result.reason === "bad_device_token" ||
      result.reason === "unregistered" ||
      result.reason === "network_error" ||
      result.reason === "request_timeout";
    const failureCount =
      (reset ? 0 : row.failure_count) + (upstreamFailure ? 1 : 0);
    const cleanupCandidate =
      result.cleanup !== "none" || result.reason === "topic_error";
    const cleanupCandidateCount =
      (reset ? 0 : row.cleanup_candidate_count) + (cleanupCandidate ? 1 : 0);
    const shouldOpenDelivery =
      result.configurationFailure ||
      (requestCount >= circuit.minimumAttempts &&
        failureCount / requestCount > circuit.failureRate);
    const shouldSuspendCleanup =
      result.reason === "topic_error" ||
      (requestCount >= circuit.minimumAttempts &&
        cleanupCandidateCount / requestCount > circuit.failureRate);
    const deliveryWasOpen =
      row?.circuit_open_until !== null &&
      row?.circuit_open_until !== undefined &&
      row.circuit_open_until > now;
    const cleanupWasSuspended =
      row?.cleanup_suspended_until !== null &&
      row?.cleanup_suspended_until !== undefined &&
      row.cleanup_suspended_until > now;
    const circuitOpenUntil = shouldOpenDelivery
      ? now + circuit.openMs
      : deliveryWasOpen
        ? row.circuit_open_until
        : null;
    const cleanupSuspendedUntil = shouldSuspendCleanup
      ? now + circuit.openMs
      : cleanupWasSuspended
        ? row.cleanup_suspended_until
        : null;
    sql.exec(
      `UPDATE apns_health SET window_started_at = ?, request_count = ?,
        failure_count = ?, circuit_open_until = ?,
        cleanup_candidate_count = ?, cleanup_suspended_until = ?
       WHERE singleton = 1`,
      reset ? now : (row?.window_started_at ?? now),
      requestCount,
      failureCount,
      circuitOpenUntil,
      cleanupCandidateCount,
      cleanupSuspendedUntil,
    );
    if (shouldOpenDelivery && !deliveryWasOpen) {
      logCircuitTransition("delivery_circuit_opened");
    }
    if (shouldSuspendCleanup && !cleanupWasSuspended) {
      logCircuitTransition("cleanup_suspended");
    }
  }

  private circuitOpen(): boolean {
    const until = this.ctx.storage.sql
      .exec<{
        circuit_open_until: number | null;
      }>("SELECT circuit_open_until FROM apns_health WHERE singleton = 1")
      .one()?.circuit_open_until;
    return until !== null && until !== undefined && until > Date.now();
  }

  private cleanupCircuitOpen(): boolean {
    const until = this.ctx.storage.sql
      .exec<{ cleanup_suspended_until: number | null }>(
        `SELECT cleanup_suspended_until FROM apns_health
         WHERE singleton = 1`,
      )
      .one()?.cleanup_suspended_until;
    return until !== null && until !== undefined && until > Date.now();
  }

  private circuitConfiguration(): {
    failureRate: number;
    minimumAttempts: number;
    openMs: number;
    windowMs: number;
  } {
    return {
      failureRate: boundedNumber(
        this.env.APNS_CIRCUIT_FAILURE_RATE,
        0.05,
        0.001,
        1,
      ),
      minimumAttempts: Math.floor(
        boundedNumber(this.env.APNS_CIRCUIT_MIN_ATTEMPTS, 10, 1, 10_000),
      ),
      openMs:
        boundedNumber(this.env.APNS_CIRCUIT_OPEN_SECONDS, 300, 10, 3_600) *
        1_000,
      windowMs:
        boundedNumber(this.env.APNS_CIRCUIT_WINDOW_SECONDS, 300, 10, 3_600) *
        1_000,
    };
  }

  private refreshEventState(
    eventID: string,
    invalidRemovedThisAttempt: number,
  ): void {
    const pending =
      this.ctx.storage.sql
        .exec<CountRow>(
          `SELECT COUNT(*) AS count FROM delivery_batches
           WHERE idempotency_key = ? AND state <> 'completed'`,
          eventID,
        )
        .one()?.count ?? 0;
    const aggregates = this.ctx.storage.sql
      .exec<{ accepted: number; failed: number }>(
        `SELECT
          SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
          SUM(CASE WHEN status IN ('permanent', 'unknown') THEN 1 ELSE 0 END)
            AS failed
         FROM event_deliveries WHERE idempotency_key = ?`,
        eventID,
      )
      .one();
    this.ctx.storage.sql.exec(
      `UPDATE events SET state = ?, completed_at = ?, accepted = ?,
        failed = ?, invalid_removed = invalid_removed + ?
       WHERE idempotency_key = ?`,
      pending === 0 ? "completed" : "delivering",
      pending === 0 ? Date.now() : null,
      aggregates?.accepted ?? 0,
      aggregates?.failed ?? 0,
      invalidRemovedThisAttempt,
      eventID,
    );
  }

  private pendingBatchIDs(eventID: string): number[] {
    return this.ctx.storage.sql
      .exec<{ batch_id: number }>(
        `SELECT batch_id FROM delivery_batches
         WHERE idempotency_key = ? AND state = 'pending' ORDER BY batch_id`,
        eventID,
      )
      .toArray()
      .map((row) => row.batch_id);
  }

  private async scheduleDeliveryRecoveryAlarm(): Promise<void> {
    const deliveryRecoverAt = this.ctx.storage.sql
      .exec<{ recover_at: number | null }>(
        `SELECT MIN(
          CASE
            WHEN state = 'pending' THEN MAX(updated_at + ?, next_attempt_at)
            WHEN state = 'processing' THEN updated_at + ?
            WHEN state = 'enqueued' THEN updated_at + ?
            ELSE NULL
          END
        ) AS recover_at
        FROM delivery_batches
        WHERE state IN ('pending', 'processing', 'enqueued')`,
        DELIVERY_OUTBOX_RETRY_MS,
        DELIVERY_PROCESSING_LEASE_MS,
        DELIVERY_ENQUEUED_RECOVERY_MS,
      )
      .one()?.recover_at;
    const retentionAt = this.ctx.storage.sql
      .exec<{ retention_at: number | null }>(
        `SELECT MIN(created_at + ?) AS retention_at
         FROM events WHERE state = 'completed'`,
        EVENT_RETENTION_MS,
      )
      .one()?.retention_at;
    const controlsAt = this.ctx.storage.sql
      .exec<{
        due: number | null;
      }>(
        "SELECT MIN(created_at + ?) AS due FROM notification_retirements",
        EVENT_RETENTION_MS,
      )
      .one()?.due;
    const candidates = [deliveryRecoverAt, retentionAt, controlsAt].filter(
      (value): value is number => value !== null && value !== undefined,
    );
    if (candidates.length > 0) {
      await this.ctx.storage.setAlarm(
        Math.max(Date.now() + 1_000, Math.min(...candidates)),
      );
    }
  }

  private installationAuthorized(
    installationID: string,
    capabilityDigest: string,
  ): boolean {
    const stored = this.ctx.storage.sql
      .exec<{ installation_capability_digest: string }>(
        `SELECT installation_capability_digest FROM devices
         WHERE installation_id = ?`,
        installationID,
      )
      .toArray()[0]?.installation_capability_digest;
    return Boolean(stored && constantTimeEqual(stored, capabilityDigest));
  }

  private inbox(): InboxRow | undefined {
    return this.ctx.storage.sql
      .exec<InboxRow>(
        "SELECT app_id, installation_id, installation_capability_digest, last_token_version FROM private_inbox WHERE singleton = 1",
      )
      .toArray()[0];
  }

  private state(): StateRow {
    if (!this.prepareExistingSchema()) {
      return {
        provisioned_at: null,
        admin_capability_digest: null,
        closed_at: null,
      };
    }
    return (
      this.ctx.storage.sql
        .exec<StateRow>(
          `SELECT provisioned_at, admin_capability_digest, closed_at
           FROM channel_state WHERE singleton = 1`,
        )
        .one() ?? {
        provisioned_at: null,
        admin_capability_digest: null,
        closed_at: null,
      }
    );
  }

  private isUsable(): boolean {
    const state = this.state();
    return state.provisioned_at !== null && state.closed_at === null;
  }

  private prepareExistingSchema(): boolean {
    if (this.schemaReady === true) return true;
    const row = this.ctx.storage.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM sqlite_master
         WHERE type = 'table' AND name = 'schema_metadata'`,
      )
      .one();
    if ((row?.count ?? 0) !== 1) {
      this.schemaReady = false;
      return false;
    }

    applySchemaMigrations(
      this.ctx.storage,
      CHANNEL_SCHEMA_VERSION,
      CHANNEL_SCHEMA_MIGRATIONS,
    );
    this.assertCurrentSchemaVersion();
    this.schemaReady = true;
    return true;
  }

  private assertCurrentSchemaVersion(): void {
    const version = this.ctx.storage.sql
      .exec<{
        version: number;
      }>("SELECT version FROM schema_metadata WHERE singleton = 1")
      .one()?.version;
    if (version !== CHANNEL_SCHEMA_VERSION) {
      throw new Error("Unsupported channel schema version");
    }
  }

  private takeRateLimit(
    operation: string,
    maximum: number,
    windowMs: number,
  ): { allowed: true } | { allowed: false; retryAfter: number } {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const row = sql
      .exec<{
        window_started_at: number;
        request_count: number;
      }>(
        "SELECT window_started_at, request_count FROM rate_limits WHERE operation = ?",
        operation,
      )
      .toArray()[0];
    if (!row || now - row.window_started_at >= windowMs) {
      sql.exec(
        `INSERT INTO rate_limits(operation, window_started_at, request_count)
         VALUES (?, ?, 1) ON CONFLICT(operation) DO UPDATE SET
          window_started_at = excluded.window_started_at, request_count = 1`,
        operation,
        now,
      );
      return { allowed: true };
    }
    if (row.request_count >= maximum) {
      return {
        allowed: false,
        retryAfter: Math.max(
          1,
          Math.ceil((windowMs - (now - row.window_started_at)) / 1_000),
        ),
      };
    }
    sql.exec(
      "UPDATE rate_limits SET request_count = request_count + 1 WHERE operation = ?",
      operation,
    );
    return { allowed: true };
  }

  private pruneEvents(): void {
    const cutoff = Date.now() - EVENT_RETENTION_MS;
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM notification_controls WHERE created_at <= ?", cutoff);
    sql.exec(
      "DELETE FROM notification_retirements WHERE created_at <= ?",
      cutoff,
    );
    sql.exec(
      `DELETE FROM event_deliveries WHERE idempotency_key IN (
        SELECT idempotency_key FROM events
        WHERE created_at <= ? AND state = 'completed'
      )`,
      cutoff,
    );
    sql.exec(
      `DELETE FROM delivery_batches WHERE idempotency_key IN (
        SELECT idempotency_key FROM events
        WHERE created_at <= ? AND state = 'completed'
      )`,
      cutoff,
    );
    sql.exec(
      `DELETE FROM notification_digest_keys WHERE idempotency_key IN (
        SELECT idempotency_key FROM events
        WHERE created_at <= ? AND state = 'completed'
      )`,
      cutoff,
    );
    sql.exec(
      "DELETE FROM events WHERE created_at <= ? AND state = 'completed'",
      cutoff,
    );
  }

  private async withExclusive<T>(operation: () => Promise<T> | T): Promise<T> {
    const previous = this.exclusiveTail;
    let release = (): void => undefined;
    this.exclusiveTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

function rateFailure(
  retryAfter: number,
): Extract<MutationFailure, { code: "rate_limited" }> {
  return { ok: false, code: "rate_limited", retryAfter };
}

function circuitOpenResult(): ApnsResult {
  return {
    accepted: false,
    cleanup: "none",
    configurationFailure: false,
    retryable: true,
    status: 503,
    reason: "circuit_open",
    latencyMs: 0,
  };
}

function logCircuitTransition(
  outcome: "cleanup_suspended" | "delivery_circuit_opened",
): void {
  console.warn(
    JSON.stringify({
      schema: "apnw.apns_circuit.v1",
      operation: "apns_delivery",
      outcome,
    }),
  );
}

function boundedNumber(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : fallback;
}
