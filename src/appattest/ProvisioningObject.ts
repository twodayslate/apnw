import { callShared, canonicalKeyID, spkiFromPem, SharedAppAttestUnavailable, SharedBuildNotAllowed, type SharedKey } from "./shared";
import { DurableObject } from "cloudflare:workers";
import { getApp, type AppConfig } from "../apps";
import { encodeBase64Url } from "../auth";
import { getProviderToken } from "../apns/jwt";
import { applySchemaMigrations } from "../storage/schema";
import type { Env } from "../types";
import { cachedReceiptExpired, verifyAppAttestReceipt } from "./receipt";
import {
  AppAttestVerificationError,
  validateAssertionPolicy,
  verifyAttestation,
  type VerifiedAttestation,
} from "./verifier";
import {
  PROVISIONING_SCHEMA,
  PROVISIONING_SCHEMA_MIGRATIONS,
  PROVISIONING_SCHEMA_VERSION,
} from "./schema";

const CHALLENGE_TTL_MS = 5 * 60 * 1_000;
const MAX_OUTSTANDING_CHALLENGES_PER_KEY = 8;
export const MAX_OUTSTANDING_CHALLENGES_PER_SHARD = 512;

class EnrollmentRequired extends Error {}

export type ProvisioningFailure =
  | { ok: false; code: "invalid_attestation" }
  | { ok: false; code: "build_not_allowed"; buildPolicyId?: string; registered?: boolean }
  | { ok: false; code: "enrollment_required" }
  | { ok: false; code: "verification_unavailable" }
  | { ok: false; code: "rate_limited"; retryAfter: number };

export type ChallengeResult =
  | {
      ok: true;
      challengeID: string;
      challenge: string;
      expiresIn: number;
      registered: boolean;
      keyStatus?: string;
      serviceStatus: "ready" | "receipt_expired";
      buildPolicyId?: string;
    }
  | ProvisioningFailure;

export type KeyRegistrationResult =
  | { ok: true; registered: boolean }
  | ProvisioningFailure;

export type ProvisionResult =
  | { ok: true; provisioned: boolean }
  | ProvisioningFailure;

interface ChallengeRow extends Record<string, SqlStorageValue> {
  challenge: string;
  purpose: string;
  key_id: string;
  binding_digest: string | null;
  expires_at: number;
  used_at: number | null;
}

interface KeyRow extends Record<string, SqlStorageValue> {
  app_id: string;
  public_key_spki: string;
  assertion_counter: number;
  fraud_status: FraudStatus;
  validation_category: number | null;
  bundle_version: string | null;
  fraud_receipt: string;
}

type FraudStatus = "accepted" | "blocked" | "error" | "pending";

interface FraudRow extends Record<string, SqlStorageValue> {
  key_id: string;
  app_id: string;
  public_key_spki: string;
  fraud_receipt: string;
  fraud_status: FraudStatus;
  fraud_attempt_count: number;
}

export class ProvisioningObject extends DurableObject<Env> {
  // Keep the durable challenge live during the service call. A restarted
  // object can reconcile with the shared Worker without a stranded lock.
  private readonly enrollmentsInFlight = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.initializeSchema();
  }

  private initializeSchema(): void {
    const sql = this.ctx.storage.sql;
    const hasMetadata =
      sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM sqlite_master
           WHERE type = 'table' AND name = 'schema_metadata'`,
        )
        .one()?.count === 1;
    if (!hasMetadata) {
      sql.exec(PROVISIONING_SCHEMA);
      this.assertCurrentSchemaVersion();
      return;
    }

    applySchemaMigrations(
      this.ctx.storage,
      PROVISIONING_SCHEMA_VERSION,
      PROVISIONING_SCHEMA_MIGRATIONS,
    );
    this.assertCurrentSchemaVersion();
  }

  private assertCurrentSchemaVersion(): void {
    const version = this.ctx.storage.sql
      .exec<{ version: number }>(
        "SELECT version FROM schema_metadata WHERE singleton = 1",
      )
      .one()?.version;
    if (version !== PROVISIONING_SCHEMA_VERSION) {
      throw new Error("Unsupported provisioning schema version");
    }
  }

  async issueChallenge(input: {
    appID: string;
    bindingDigest?: string;
    keyID: string;
    purpose: "key-attestation" | "channel-provision";
  }): Promise<ChallengeResult> {
    const keyReference = await appAttestKeyReference(input.keyID);
    const shardLimit = this.takeRateLimit(
      "shard:challenge",
      10_000,
      60_000,
    );
    if (!shardLimit.allowed) {
      return {
        ok: false,
        code: "rate_limited",
        retryAfter: shardLimit.retryAfter,
      };
    }
    const now = Date.now();
    const capacity = this.challengeSlot(keyReference);
    if (!capacity.ok) return capacity;
    const limit = this.takeRateLimit(
      `challenge:${keyReference}`,
      120,
      60_000,
    );
    if (!limit.allowed) {
      return {
        ok: false,
        code: "rate_limited",
        retryAfter: limit.retryAfter,
      };
    }
    const challengeID = crypto.randomUUID();
    let remote: Record<string, unknown>;
    let registered = false;
    let serviceStatus: "ready" | "receipt_expired" = "ready";
    try {
      remote = await callShared(this.env, input.appID, "challenge", {
        keyId: canonicalKeyID(input.keyID), purpose: input.purpose === "key-attestation" ? "attestation" : "assertion",
      });
      if (typeof remote.challenge !== "string" || typeof remote.registered !== "boolean" ||
          (remote.buildPolicyId !== undefined && typeof remote.buildPolicyId !== "string") ||
          (remote.keyStatus !== undefined && !["unknown", "registered", "revoked"].includes(remote.keyStatus as string))) {
        throw new SharedAppAttestUnavailable();
      }
      registered = remote.registered;
      if (registered) {
        const app = getApp(input.appID);
        if (!app) throw new AppAttestVerificationError();
        try {
          await this.hydratePolicyKey(app, input.appID, input.keyID);
        } catch (error) {
          // Service receipt freshness is independent of shared registration.
          if (!(error instanceof EnrollmentRequired)) throw error;
          serviceStatus = "receipt_expired";
        }
      }
    } catch (error) {
      if (error instanceof AppAttestVerificationError) return { ok: false, code: "invalid_attestation" };
      return { ok: false, code: "verification_unavailable" };
    }
    // The binding await may have filled the shard or started an enrollment.
    // Recheck immediately before replacing a challenge, without another await.
    const slot = this.challengeSlot(keyReference);
    if (!slot.ok) return slot;
    const challenge = encodeBase64Url(new TextEncoder().encode(remote.challenge as string));
    this.ctx.storage.transactionSync(() => {
      if (slot.evict) this.deleteChallenge(slot.evict);
      this.ctx.storage.sql.exec(
        `INSERT INTO challenges(
          challenge_id, challenge, purpose, key_id, binding_digest, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        challengeID,
        challenge,
        input.purpose,
        keyReference,
        input.bindingDigest ?? null,
        now + CHALLENGE_TTL_MS,
      );
    });
    return {
      ok: true,
      challengeID,
      challenge,
      expiresIn: CHALLENGE_TTL_MS / 1_000,
      registered,
      ...(remote.keyStatus !== undefined && { keyStatus: remote.keyStatus as string }),
      serviceStatus,
      ...(typeof remote.buildPolicyId === "string" && { buildPolicyId: remote.buildPolicyId }),
    };
  }

  async registerKey(input: {
    app: AppConfig;
    appID: string;
    attestation: Uint8Array;
    challengeID: string;
    keyID: string;
  }): Promise<KeyRegistrationResult> {
    const keyReference = await appAttestKeyReference(input.keyID);
    const shardLimit = this.takeRateLimit(
      "shard:attestation",
      2_000,
      60_000,
    );
    if (!shardLimit.allowed) {
      return {
        ok: false,
        code: "rate_limited",
        retryAfter: shardLimit.retryAfter,
      };
    }
    const limit = this.takeRateLimit(
      `attestation:${keyReference}`,
      30,
      60_000,
    );
    if (!limit.allowed) {
      return {
        ok: false,
        code: "rate_limited",
        retryAfter: limit.retryAfter,
      };
    }
    const challenge = this.findChallenge(
      input.challengeID,
      "key-attestation",
      keyReference,
    );
    if (!challenge) return { ok: false, code: "invalid_attestation" };
    if (this.enrollmentsInFlight.has(input.challengeID)) {
      return { ok: false, code: "verification_unavailable" };
    }
    const existing = this.localKey(keyReference);
    // Protect the original proof during the binding call and between retries.
    // Neither a retry nor a registration check extends the original expiry.
    this.ctx.storage.sql.exec(
      "UPDATE challenges SET enrollment_pending = 1 WHERE challenge_id = ? AND enrollment_pending = 0",
      input.challengeID,
    );
    this.enrollmentsInFlight.add(input.challengeID);
    try {
      await callShared(this.env, input.appID, "attest", {
        keyId: canonicalKeyID(input.keyID), challenge: new TextDecoder("utf-8", { fatal: true }).decode(decodeCanonicalBase64Url(challenge.challenge)),
        attestation: bytesToBase64(input.attestation),
      });
    } catch (error) {
      if (error instanceof SharedAppAttestUnavailable) return { ok: false, code: "verification_unavailable" };
      if (!(error instanceof AppAttestVerificationError)) throw error;
      this.deleteChallenge(input.challengeID);
      if (error instanceof SharedBuildNotAllowed) {
        return { ok: false, code: "build_not_allowed", buildPolicyId: error.buildPolicyId, registered: error.registered };
      }
      return { ok: false, code: "invalid_attestation" };
    } finally {
      this.enrollmentsInFlight.delete(input.challengeID);
    }

    // The shared Worker has committed. A later policy lookup failure must
    // be recovered via registration status, without resubmitting this proof.
    this.deleteChallenge(input.challengeID);
    try {
      const key = await this.hydratePolicyKey(input.app, input.appID, input.keyID);
      if (!key || !isProvisioningEligibleFraudStatus(key.fraud_status)) return { ok: false, code: "invalid_attestation" };
      return { ok: true, registered: !existing };
    } catch (error) {
      if (error instanceof EnrollmentRequired) return { ok: false, code: "enrollment_required" };
      if (error instanceof AppAttestVerificationError) return { ok: false, code: "invalid_attestation" };
      if (error instanceof SharedAppAttestUnavailable) return { ok: false, code: "verification_unavailable" };
      throw error;
    }
  }

  async verifyProvision(input: {
    app: AppConfig;
    appID: string;
    assertion: Uint8Array;
    bindingDigest: string;
    challengeID: string;
    keyID: string;
  }): Promise<ProvisionResult> {
    const keyReference = await appAttestKeyReference(input.keyID);
    const shardLimit = this.takeRateLimit(
      "shard:assertion",
      10_000,
      60_000,
    );
    if (!shardLimit.allowed) {
      return {
        ok: false,
        code: "rate_limited",
        retryAfter: shardLimit.retryAfter,
      };
    }
    const limit = this.takeRateLimit(
      `assertion:${keyReference}`,
      60,
      60_000,
    );
    if (!limit.allowed) {
      return {
        ok: false,
        code: "rate_limited",
        retryAfter: limit.retryAfter,
      };
    }
    const challenge = this.findChallenge(
      input.challengeID,
      "channel-provision",
      keyReference,
      input.bindingDigest,
    );
    if (!challenge || !this.deleteChallenge(input.challengeID)) {
      return { ok: false, code: "invalid_attestation" };
    }
    try {
      const key = await this.hydratePolicyKey(input.app, input.appID, input.keyID);
      if (!key || key.app_id !== input.appID || !isProvisioningEligibleFraudStatus(key.fraud_status)) {
        return { ok: false, code: "invalid_attestation" };
      }
      const verified = await validateAssertionPolicy({
        app: input.app, appAttestEnvironment: this.env.APP_ATTEST_ENVIRONMENT,
        assertion: input.assertion, previousCounter: key.assertion_counter, teamID: this.env.APNS_TEAM_ID,
      });
      const payload = concatBytes(decodeCanonicalBase64Url(challenge.challenge), hexToBytes(input.bindingDigest));
      const result = await callShared(this.env, input.appID, "verify", {
        keyId: canonicalKeyID(input.keyID),
        challenge: new TextDecoder("utf-8", { fatal: true }).decode(decodeCanonicalBase64Url(challenge.challenge)),
        assertion: bytesToBase64(input.assertion), payloadBase64: bytesToBase64(payload),
      });
      if (result.appId !== input.appID || result.audience !== "apnw" || result.method !== "app_attest" ||
        result.environment !== this.env.APP_ATTEST_ENVIRONMENT || result.appleAppId !== `${this.env.APNS_TEAM_ID}.${input.app.bundleID}` ||
        result.signCount !== verified.counter) throw new SharedAppAttestUnavailable();
      const cursor = this.ctx.storage.sql.exec(
        `UPDATE app_attest_keys SET assertion_counter = ?,
          validation_category = ?, bundle_version = ?, last_used_at = ?
         WHERE key_id = ? AND assertion_counter = ?`,
        verified.counter,
        verified.validationCategory ?? null,
        verified.bundleVersion ?? null,
        Date.now(),
        keyReference,
        key.assertion_counter,
      );
      if (cursor.rowsWritten !== 1) {
        return { ok: false, code: "invalid_attestation" };
      }
      return { ok: true, provisioned: true };
    } catch (error) {
      if (error instanceof EnrollmentRequired) return { ok: false, code: "enrollment_required" };
      if (error instanceof SharedBuildNotAllowed) return {
        ok: false, code: "build_not_allowed", buildPolicyId: error.buildPolicyId, registered: error.registered,
      };
      if (error instanceof SharedAppAttestUnavailable) return { ok: false, code: "verification_unavailable" };
      if (error instanceof AppAttestVerificationError) {
        return { ok: false, code: "invalid_attestation" };
      }
      throw error;
    }
  }

  private localKey(keyReference: string): KeyRow | undefined {
    return this.ctx.storage.sql.exec<KeyRow>(
      `SELECT app_id, public_key_spki, assertion_counter, fraud_status, validation_category, bundle_version, fraud_receipt
       FROM app_attest_keys WHERE key_id = ?`, keyReference,
    ).toArray()[0];
  }

  private async sharedKey(appID: string, keyID: string): Promise<SharedKey | undefined> {
    const remote = await callShared(this.env, appID, "key", { keyId: canonicalKeyID(keyID) });
    const app = getApp(appID);
    if (remote.ok !== true) return undefined;
    if (!app || remote.appId !== appID || remote.audience !== "apnw" ||
      remote.appleAppId !== `${this.env.APNS_TEAM_ID}.${app.bundleID}` ||
      remote.environment !== this.env.APP_ATTEST_ENVIRONMENT || typeof remote.publicKey !== "string" ||
      typeof remote.signCount !== "number" || !Number.isInteger(remote.signCount)) throw new AppAttestVerificationError();
    return remote as unknown as SharedKey;
  }

  private async hydratePolicyKey(app: AppConfig, appID: string, keyID: string): Promise<KeyRow | undefined> {
    const keyReference = await appAttestKeyReference(keyID);
    const remote = await this.sharedKey(appID, keyID);
    if (!remote) return undefined;
    const existing = this.localKey(keyReference);
    if (existing) {
      if (existing.app_id !== appID || existing.public_key_spki !== spkiFromPem(remote.publicKey)) throw new AppAttestVerificationError();
      // A known fraud denial stays blocked. For other keys, use the latest
      // verified local receipt rather than the original shared enrollment.
      let expired: boolean;
      try { expired = cachedReceiptExpired(decodeFraudReceiptBase64(existing.fraud_receipt)); }
      catch { throw new AppAttestVerificationError(); }
      if (existing.fraud_status !== "blocked" && expired) throw new EnrollmentRequired();
      return existing;
    }
    const evidence = remote.evidence;
    if (!evidence || typeof evidence.attestation !== "string" || typeof evidence.client_data_hash !== "string" ||
      typeof evidence.attested_at !== "number" || evidence.attested_at > Date.now() + 60_000) throw new AppAttestVerificationError();
    const clientDataHash = decodeFraudReceiptBase64(evidence.client_data_hash);
    const verified = await verifyAttestation({
      app, appAttestEnvironment: this.env.APP_ATTEST_ENVIRONMENT,
      attestation: decodeFraudReceiptBase64(evidence.attestation),
      clientDataHash, keyID,
      rootCertificatePem: this.env.APP_ATTEST_ROOT_CERT_PEM, teamID: this.env.APNS_TEAM_ID,
      verificationTime: evidence.attested_at,
      enforceBuildPolicy: false,
    });
    if (verified.publicKeySpki !== spkiFromPem(remote.publicKey)) throw new AppAttestVerificationError();
    let expirationTime: number | undefined;
    try {
      ({ expirationTime } = await verifyAppAttestReceipt({
        type: "ATTEST",
        expectedAppID: remote.appleAppId,
        expectedPublicKeySpki: verified.publicKeySpki,
        environment: remote.environment,
        receipt: verified.receipt,
        verificationTime: evidence.attested_at,
        clientDataHash,
      }));
    } catch {
      throw new AppAttestVerificationError();
    }
    // Historical verification proves the original enrollment, but Apple may
    // refuse to exchange its receipt after expiry. Do not cache an unusable key.
    if (expirationTime !== undefined && expirationTime <= Date.now()) throw new EnrollmentRequired();
    await this.cachePolicyKey(appID, keyReference, verified);
    return this.localKey(keyReference);
  }

  private async cachePolicyKey(
    appID: string,
    keyReference: string,
    verified: VerifiedAttestation,
  ): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO app_attest_keys(
        key_id, app_id, public_key_spki, assertion_counter, validation_category, bundle_version,
        fraud_receipt, fraud_status, fraud_assessed_at, fraud_attempt_count, fraud_next_attempt_at,
        fraud_risk_metric, created_at, last_used_at
      ) VALUES (?, ?, ?, 0, ?, ?, ?, 'pending', NULL, 0, ?, NULL, ?, ?)
      ON CONFLICT(key_id) DO NOTHING`,
      keyReference, appID, verified.publicKeySpki, verified.validationCategory ?? null,
      verified.bundleVersion ?? null, bytesToBase64(verified.receipt), now, now, now,
    );
    await this.assessFraud(keyReference);
  }

  private findChallenge(
    challengeID: string,
    purpose: "key-attestation" | "channel-provision",
    keyID: string,
    bindingDigest?: string,
  ): ChallengeRow | undefined {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<ChallengeRow>(
        `SELECT challenge, purpose, key_id, binding_digest, expires_at, used_at
         FROM challenges WHERE challenge_id = ?`,
        challengeID,
      )
      .toArray()[0];
    if (
      !row ||
      row.used_at !== null ||
      row.expires_at <= Date.now() ||
      row.purpose !== purpose ||
      row.key_id !== keyID ||
      (row.binding_digest ?? undefined) !== bindingDigest
    ) {
      return undefined;
    }
    return row;
  }

  private deleteChallenge(challengeID: string): boolean {
    return this.ctx.storage.sql.exec(
      "DELETE FROM challenges WHERE challenge_id = ? AND used_at IS NULL",
      challengeID,
    ).rowsWritten === 1;
  }

  private takeRateLimit(
    rateKey: string,
    maximum: number,
    windowMs: number,
  ): { allowed: true } | { allowed: false; retryAfter: number } {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const row = sql
      .exec<{ window_started_at: number; request_count: number }>(
        "SELECT window_started_at, request_count FROM rate_limits WHERE rate_key = ?",
        rateKey,
      )
      .toArray()[0];
    if (!row || now - row.window_started_at >= windowMs) {
      sql.exec(
        `INSERT INTO rate_limits(rate_key, window_started_at, request_count)
         VALUES (?, ?, 1) ON CONFLICT(rate_key) DO UPDATE SET
           window_started_at = excluded.window_started_at, request_count = 1`,
        rateKey,
        now,
      );
      return { allowed: true };
    }
    if (row.request_count >= maximum) {
      return {
        allowed: false,
        retryAfter: Math.max(1, Math.ceil((windowMs - (now - row.window_started_at)) / 1_000)),
      };
    }
    sql.exec(
      "UPDATE rate_limits SET request_count = request_count + 1 WHERE rate_key = ?",
      rateKey,
    );
    return { allowed: true };
  }

  private challengeSlot(keyReference: string):
    | { ok: true; evict?: string }
    | { ok: false; code: "rate_limited"; retryAfter: number } {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM challenges WHERE expires_at <= ?", now);
    sql.exec("DELETE FROM rate_limits WHERE window_started_at < ?", now - 10 * 60 * 1_000);
    const full = (expiry: number) => ({
      ok: false as const,
      code: "rate_limited" as const,
      retryAfter: Math.max(1, Math.ceil((expiry - now) / 1_000)),
    });
    const shard = sql.exec<{ count: number; next_expiry: number | null }>(
      "SELECT COUNT(*) AS count, MIN(expires_at) AS next_expiry FROM challenges WHERE used_at IS NULL",
    ).one();
    if (shard.count >= MAX_OUTSTANDING_CHALLENGES_PER_SHARD) {
      return full(shard.next_expiry ?? now);
    }
    if (shard.count < MAX_OUTSTANDING_CHALLENGES_PER_KEY) return { ok: true };

    // Keep submitted enrollments first, then the newest unused challenges.
    // If even the last slot is protected, wait for the earliest expiry.
    const last = sql.exec<{ challenge_id: string; enrollment_pending: number; expires_at: number }>(
      `SELECT challenge_id, enrollment_pending, expires_at FROM challenges
       WHERE key_id = ? AND used_at IS NULL
       ORDER BY enrollment_pending DESC, expires_at DESC, rowid DESC LIMIT 1 OFFSET ?`,
      keyReference,
      MAX_OUTSTANDING_CHALLENGES_PER_KEY - 1,
    ).toArray()[0];
    if (!last) return { ok: true };
    if (last.enrollment_pending) return full(last.expires_at);
    return { ok: true, evict: last.challenge_id };
  }

  async alarm(): Promise<void> {
    const due = this.ctx.storage.sql
      .exec<{ key_id: string }>(
        `SELECT key_id FROM app_attest_keys
         WHERE fraud_status IN ('pending', 'accepted', 'blocked', 'error')
           AND fraud_next_attempt_at IS NOT NULL
           AND fraud_next_attempt_at <= ?
         ORDER BY fraud_next_attempt_at ASC LIMIT 20`,
        Date.now(),
      )
      .toArray();
    for (const row of due) {
      await this.assessFraud(row.key_id);
    }
    await this.scheduleFraudAlarm();
  }

  private async assessFraud(keyReference: string): Promise<void> {
    const row = this.ctx.storage.sql
      .exec<FraudRow>(
        `SELECT key_id, app_id, public_key_spki, fraud_receipt, fraud_status,
          fraud_attempt_count
         FROM app_attest_keys WHERE key_id = ?`,
        keyReference,
      )
      .toArray()[0];
    if (!row) return;
    const app = getApp(row.app_id);
    if (!app) {
      logFraudAssessment("configuration_error", row.app_id);
      this.markFraudRetry(
        keyReference,
        row.fraud_attempt_count,
        row.fraud_status === "blocked" ? "blocked" : "error",
      );
      return;
    }

    try {
      const token = await getProviderToken(
        this.env.APNS_TEAM_ID,
        this.env.DEVICECHECK_KEY_ID,
        this.env.DEVICECHECK_KEY_P8,
      );
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      let response: Response;
      try {
        const baseURL =
          this.env.APP_ATTEST_ENVIRONMENT === "development"
            ? "https://data-development.appattest.apple.com"
            : "https://data.appattest.apple.com";
        response = await fetch(`${baseURL}/v1/attestationData`, {
          method: "POST",
          headers: {
            Authorization: token,
            "Content-Type": "application/octet-stream",
          },
          body: fraudReceiptRequestBody(row.fraud_receipt),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      if (response.status === 304) {
        this.markFraudRetry(
          keyReference,
          row.fraud_attempt_count,
          row.fraud_status,
          15 * 60 * 1_000,
        );
        return;
      }
      if (response.status !== 200) {
        logFraudAssessment(
          response.status === 400 || response.status === 404
            ? "receipt_rejected"
            : response.status === 401
              ? "authorization_failed"
              : response.status === 429
                ? "throttled"
                : response.status >= 500
                  ? "upstream_unavailable"
                  : "unexpected_status",
          row.app_id,
        );
        this.markFraudRetry(
          keyReference,
          row.fraud_attempt_count,
          row.fraud_status === "blocked"
            ? "blocked"
            : fraudStatusForHttpFailure(response.status),
        );
        return;
      }

      const updatedReceiptText = (await response.text()).trim();
      const updatedReceipt = decodeFraudReceiptBase64(updatedReceiptText);
      const claims = await verifyAppAttestReceipt({
        expectedAppID: `${this.env.APNS_TEAM_ID}.${app.bundleID}`,
        expectedPublicKeySpki: row.public_key_spki,
        receipt: updatedReceipt,
        type: "RECEIPT",
        environment: this.env.APP_ATTEST_ENVIRONMENT,
      });
      const status =
        claims.riskMetric! > app.appAttest.maxFraudRiskMetric
          ? "blocked"
          : "accepted";
      if (status === "blocked") {
        logFraudAssessment("risk_blocked", row.app_id);
      }
      const refreshAt = Math.max(
        Date.now() + 60_000,
        claims.notBefore ?? Date.now() + 24 * 60 * 60 * 1_000,
      );
      this.ctx.storage.sql.exec(
        `UPDATE app_attest_keys SET fraud_receipt = ?, fraud_status = ?,
          fraud_assessed_at = ?, fraud_attempt_count = 0,
          fraud_next_attempt_at = ?, fraud_risk_metric = ?
         WHERE key_id = ?`,
        updatedReceiptText,
        status,
        Date.now(),
        refreshAt,
        claims.riskMetric!,
        keyReference,
      );
      await this.scheduleFraudAlarm();
    } catch {
      logFraudAssessment("exchange_or_verification_failed", row.app_id);
      this.markFraudRetry(
        keyReference,
        row.fraud_attempt_count,
        row.fraud_status === "blocked" ? "blocked" : "pending",
      );
    }
  }

  private markFraudRetry(
    keyReference: string,
    previousAttempts: number,
    status: FraudStatus,
    fixedDelay?: number,
  ): void {
    const attempts = previousAttempts + 1;
    const delay =
      fixedDelay ??
      Math.min(
        24 * 60 * 60 * 1_000,
        60_000 * 2 ** Math.min(attempts - 1, 10),
      );
    this.ctx.storage.sql.exec(
      `UPDATE app_attest_keys SET fraud_status = ?,
        fraud_attempt_count = ?, fraud_next_attempt_at = ?
       WHERE key_id = ?`,
      status,
      attempts,
      Date.now() + delay,
      keyReference,
    );
    this.ctx.waitUntil(this.scheduleFraudAlarm());
  }

  private async scheduleFraudAlarm(): Promise<void> {
    const next = this.ctx.storage.sql
      .exec<{ fraud_next_attempt_at: number }>(
        `SELECT fraud_next_attempt_at FROM app_attest_keys
         WHERE fraud_status IN ('pending', 'accepted', 'blocked', 'error')
           AND fraud_next_attempt_at IS NOT NULL
         ORDER BY fraud_next_attempt_at ASC LIMIT 1`,
      )
      .toArray()[0]?.fraud_next_attempt_at;
    if (next !== undefined) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1_000, next));
    }
  }
}

export function isProvisioningEligibleFraudStatus(
  status: string,
): boolean {
  return status === "accepted" || status === "pending";
}

export function fraudStatusForHttpFailure(status: number): FraudStatus {
  return status === 429 || status >= 500 ? "pending" : "error";
}

function decodeCanonicalBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(normalized), (character) => character.charCodeAt(0));
}

function hexToBytes(value: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2}){32}$/.test(value)) throw new Error("digest");
  return Uint8Array.from(value.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// Apple's attestationData endpoint expects the complete base64 string.
export function fraudReceiptRequestBody(value: string): string {
  decodeFraudReceiptBase64(value);
  return value;
}

function decodeFraudReceiptBase64(value: string): Uint8Array {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw new Error("Invalid App Attest receipt");
  }
  const bytes = Uint8Array.from(atob(value), (character) =>
    character.charCodeAt(0),
  );
  if (bytesToBase64(bytes) !== value) {
    throw new Error("Invalid App Attest receipt");
  }
  return bytes;
}

function logFraudAssessment(
  outcome:
    | "authorization_failed"
    | "configuration_error"
    | "exchange_or_verification_failed"
    | "receipt_rejected"
    | "risk_blocked"
    | "throttled"
    | "unexpected_status"
    | "upstream_unavailable",
  appID: string,
): void {
  console.warn(
    JSON.stringify({
      schema: "apnw.app_attest_fraud.v1",
      operation: "fraud_assessment",
      outcome,
      ...(getApp(appID) ? { appID } : {}),
    }),
  );
}

async function appAttestKeyReference(keyID: string): Promise<string> {
  const normalized = keyID
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(keyID.length / 4) * 4, "=");
  const bytes = Uint8Array.from(atob(normalized), (character) =>
    character.charCodeAt(0),
  );
  if (bytes.byteLength !== 32) throw new AppAttestVerificationError();
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      bytes.slice().buffer as ArrayBuffer,
    ),
  );
  return Array.from(digest, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
