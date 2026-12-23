import { WorkerEntrypoint } from "cloudflare:workers";
import {
  requireOptions,
  requirePolicy,
  requireRevision,
  requireCancellation,
} from "./notification";
import { inboxBindingDigest } from "./inbox";
import { ProvisioningObject } from "./appattest/ProvisioningObject";
import { callShared } from "./appattest/shared";
import {
  AppAttestVerificationError,
  normalizeAppAttestKeyID,
} from "./appattest/verifier";
import { getProviderToken } from "./apns/jwt";
import { buildPayload } from "./apns/payload";
import { apps, getApp, type AppConfig } from "./apps";
import {
  AuthenticationError,
  capabilityDigest,
  capabilityValueDigest,
  channelReference,
  deriveChannelName,
  readAdminCapability,
  readCapability,
  readInstallationCapability,
  toHex,
} from "./auth";
import {
  ChannelObject,
  type DeliveryResult,
  type PublishSuccess,
} from "./channel/ChannelObject";
import { writeApnsReasonMetrics, writeMetric } from "./observability/analytics";
import { requireEventData, requireEventName } from "./event";
import {
  parseSampleRate,
  writeCompletionLog,
  type LogDetails,
} from "./observability/logger";
import type { DeliveryQueueMessage, Env, RequestContext } from "./types";
import {
  emptyBodyOnly,
  HttpError,
  readJsonObject,
  requireBase64,
  requireDeviceToken,
  requireEventCreatedAt,
  requireIdempotencyKey,
  requireInstallationID,
} from "./validation";

export { ChannelObject, ProvisioningObject };

interface Completed {
  response: Response;
  details: LogDetails;
}

const QUEUE_MESSAGE_CONCURRENCY = 4;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const context: RequestContext = {
      colo: typeof request.cf?.colo === "string" ? request.cf.colo : undefined,
      deployment: env.APNS_ENVIRONMENT,
      operation: "not_found",
      requestID: crypto.randomUUID(),
      serviceVersion: env.SERVICE_VERSION,
      startedAt: Date.now(),
    };
    let completed: Completed;
    try {
      completed = await route(request, env, context);
    } catch (error) {
      completed = handleError(error);
    }
    emitTelemetry(env, context, completed.details);
    return withSecurityHeaders(completed.response, context.requestID);
  },

  async queue(
    batch: MessageBatch<DeliveryQueueMessage>,
    env: Env,
  ): Promise<void> {
    if (!runtimeConfigurationConsistent(env)) {
      for (const _message of batch.messages) {
        emitTelemetry(env, queueContext(env), {
          outcome: "environment_mismatch",
          httpStatus: 503,
        });
      }
      batch.retryAll({ delaySeconds: 60 });
      return;
    }
    for (
      let offset = 0;
      offset < batch.messages.length;
      offset += QUEUE_MESSAGE_CONCURRENCY
    ) {
      await Promise.all(
        batch.messages
          .slice(offset, offset + QUEUE_MESSAGE_CONCURRENCY)
          .map((message) => processQueueMessage(message, env)),
      );
    }
  },
} satisfies ExportedHandler<Env, DeliveryQueueMessage>;

async function processQueueMessage(
  message: Message<DeliveryQueueMessage>,
  env: Env,
): Promise<void> {
  const body = message.body;
  if (!isDeliveryQueueMessage(body)) {
    message.ack();
    emitTelemetry(env, queueContext(env), {
      outcome: "invalid_queue_message",
      httpStatus: 400,
    });
    return;
  }
  const app = getApp(body.appID);
  if (!app) {
    message.ack();
    emitTelemetry(env, queueContext(env), {
      outcome: "invalid_queue_message",
      httpStatus: 400,
    });
    return;
  }
  const context = queueContext(env, body.appID);
  try {
    await attachChannelReference(
      context,
      env.LOG_CORRELATION_KEY,
      body.channelID,
    );
    const stub = env.CHANNELS.get(env.CHANNELS.idFromString(body.channelID));
    const result = await stub.deliverBatch(body.eventID, body.batchID, app);
    if (result.retryable) {
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    } else {
      message.ack();
    }
    emitTelemetry(env, context, {
      outcome:
        result.retryable && message.attempts >= 10
          ? "delivery_near_dlq"
          : result.retryable
            ? "delivery_retry"
            : result.held
              ? "delivery_held"
              : "delivered",
      httpStatus: result.retryable ? 503 : result.held ? 202 : 200,
      ...(result.event ? { event: result.event } : {}),
      acceptedCount: result.accepted,
      failedCount: result.failed,
      invalidTokenRemovalCount: result.invalidRemoved,
      apnsReason: result.apnsReason,
      apnsReasonCounts: result.apnsReasonCounts,
      apnsStatus: result.apnsStatus,
      ...(result.apnsRequestID ? { apnsRequestID: result.apnsRequestID } : {}),
      apnsLatencyTotalMs: result.apnsLatencyTotalMs,
      apnsLatencyMaxMs: result.apnsLatencyMaxMs,
    });
  } catch {
    message.retry({ delaySeconds: retryDelay(message.attempts) });
    emitTelemetry(env, context, {
      outcome:
        message.attempts >= 10 ? "exception_near_dlq" : "delivery_exception",
      httpStatus: 503,
    });
  }
}

async function route(
  request: Request,
  env: Env,
  context: RequestContext,
): Promise<Completed> {
  const url = new URL(request.url);
  const isHealthRequest =
    request.method === "GET" && url.pathname === "/health";
  if (isHealthRequest) context.operation = "health";
  if (!runtimeConfigurationConsistent(env)) {
    return error(
      503,
      "misconfigured",
      "Service unavailable",
      "environment_mismatch",
    );
  }
  if (isHealthRequest && !(await runtimeReady(env))) {
    return error(
      503,
      "misconfigured",
      "Service unavailable",
      "readiness_failed",
    );
  }
  if (url.search !== "") {
    throw new HttpError(404, "not_found", "Not found");
  }
  if (isHealthRequest) {
    return ok(
      {
        status: "ok",
        environment: env.APNS_ENVIRONMENT,
        version: env.SERVICE_VERSION,
      },
      { outcome: "healthy", httpStatus: 200 },
    );
  }

  const match = url.pathname.match(
    /^\/v1\/apps\/([a-z0-9_]+)\/(app-attest\/challenge|app-attest\/keys|channel|inbox|device|device\/policy|events|events\/cancel|events\/consume)$/,
  );
  if (!match) throw new HttpError(404, "not_found", "Not found");
  const appID = match[1] ?? "";
  const resource = match[2] ?? "";
  const app = getApp(appID);
  if (!app) throw new HttpError(404, "not_found", "Not found");
  context.appID = appID;

  if (resource === "app-attest/challenge" && request.method === "POST") {
    context.operation = "app_attest_challenge";
    const body = await readJsonObject(request, [
      "purpose",
      "keyID",
      "installationID",
      "deviceToken",
    ]);
    const purpose = body.purpose;
    if (
      purpose !== "attest_key" &&
      purpose !== "provision_channel" &&
      purpose !== "provision_inbox"
    ) {
      throw new HttpError(400, "invalid_request", "Invalid request");
    }
    if (
      purpose !== "provision_inbox" &&
      (body.installationID !== undefined || body.deviceToken !== undefined)
    ) {
      throw new HttpError(400, "invalid_request", "Invalid request");
    }
    const keyID = readKeyID(body.keyID);
    let bindingDigest: string | undefined;
    if (purpose === "provision_inbox") {
      const channel = await resolveChannel(request, env, context, appID);
      bindingDigest = await inboxBindingDigest({
        appID,
        environment: env.APNS_ENVIRONMENT,
        channelCapability: channel.capability,
        administratorCapability: readAdminCapability(request),
        installationCapability: readInstallationCapability(request),
        installationID: requireInstallationID(
          String(body.installationID ?? ""),
        ),
        deviceToken: requireDeviceToken(body.deviceToken),
      });
    }
    if (purpose === "provision_channel") {
      const channel = await resolveChannel(request, env, context, appID);
      const adminCapability = readAdminCapability(request);
      bindingDigest = await provisioningBindingDigest(
        appID,
        env.APNS_ENVIRONMENT,
        channel.capability,
        adminCapability,
      );
    }
    const stub = await provisioningStub(env, app, appID, keyID);
    const result = await stub.issueChallenge({
      appID,
      ...(bindingDigest ? { bindingDigest } : {}),
      keyID,
      purpose:
        purpose === "attest_key" ? "key-attestation" : "channel-provision",
    });
    if (!result.ok) return provisioningFailure(result);
    return ok(
      {
        challengeID: result.challengeID,
        challenge: result.challenge,
        expiresIn: result.expiresIn,
        registered: result.registered,
        keyStatus: result.keyStatus,
        serviceStatus: result.serviceStatus,
        buildPolicyId: result.buildPolicyId,
      },
      { outcome: "challenge_issued", httpStatus: 201 },
      201,
    );
  }

  if (resource === "app-attest/keys" && request.method === "POST") {
    context.operation = "app_attest_register";
    const body = await readJsonObject(request, [
      "keyID",
      "challengeID",
      "attestationObject",
    ]);
    const keyID = readKeyID(body.keyID);
    const challengeID = requireUUID(body.challengeID);
    const attestation = requireBase64(body.attestationObject, 64 * 1_024);
    const result = await (
      await provisioningStub(env, app, appID, keyID)
    ).registerKey({
      app,
      appID,
      attestation,
      challengeID,
      keyID,
    });
    if (!result.ok) return provisioningFailure(result);
    return ok(
      { registered: true },
      {
        outcome: result.registered
          ? "attestation_registered"
          : "attestation_already_registered",
        httpStatus: result.registered ? 201 : 200,
      },
      result.registered ? 201 : 200,
    );
  }

  const channel = await resolveChannel(request, env, context, appID);

  if (resource === "inbox" && request.method === "PUT") {
    context.operation = "provision_channel";
    const administratorCapability = readAdminCapability(request);
    const installationCapability = readInstallationCapability(request);
    const body = await readJsonObject(request, [
      "keyID",
      "challengeID",
      "assertion",
      "installationID",
      "deviceToken",
    ]);
    const keyID = readKeyID(body.keyID);
    const installationID = requireInstallationID(
      String(body.installationID ?? ""),
    );
    const deviceToken = requireDeviceToken(body.deviceToken);
    const bindingDigest = await inboxBindingDigest({
      appID,
      environment: env.APNS_ENVIRONMENT,
      channelCapability: channel.capability,
      administratorCapability,
      installationCapability,
      installationID,
      deviceToken,
    });
    const verification = await (
      await provisioningStub(env, app, appID, keyID)
    ).verifyProvision({
      app,
      appID,
      keyID,
      bindingDigest,
      assertion: requireBase64(body.assertion, 16 * 1_024),
      challengeID: requireUUID(body.challengeID),
    });
    if (!verification.ok) return provisioningFailure(verification);
    const result = await channel.stub.provisionInbox({
      appID,
      installationID,
      deviceToken,
      adminDigest: await capabilityDigest(
        "admin",
        appID,
        administratorCapability,
      ),
      installationDigest: await capabilityDigest(
        "installation",
        appID,
        installationCapability,
      ),
    });
    if (!result.ok) return mutationFailure(result);
    const status = result.alreadyProvisioned ? 200 : 201;
    return ok(
      { registered: true, recipientID: channel.stub.id.toString() },
      { outcome: "inbox_registered", httpStatus: status },
      status,
    );
  }

  if (resource === "channel" && request.method === "PUT") {
    context.operation = "provision_channel";
    const adminCapability = readAdminCapability(request);
    const adminDigest = await capabilityDigest("admin", appID, adminCapability);
    const body = await readJsonObject(request, [
      "keyID",
      "challengeID",
      "assertion",
    ]);
    const keyID = readKeyID(body.keyID);
    const bindingDigest = await provisioningBindingDigest(
      appID,
      env.APNS_ENVIRONMENT,
      channel.capability,
      adminCapability,
    );
    const verification = await (
      await provisioningStub(env, app, appID, keyID)
    ).verifyProvision({
      app,
      appID,
      assertion: requireBase64(body.assertion, 16 * 1_024),
      bindingDigest,
      challengeID: requireUUID(body.challengeID),
      keyID,
    });
    if (!verification.ok) return provisioningFailure(verification);
    const result = await channel.stub.provision(adminDigest);
    if (!result.ok) return mutationFailure(result);
    return ok(
      { provisioned: true },
      {
        outcome: result.alreadyProvisioned
          ? "already_provisioned"
          : "provisioned",
        httpStatus: result.alreadyProvisioned ? 200 : 201,
      },
      result.alreadyProvisioned ? 200 : 201,
    );
  }

  if (
    resource === "device/policy" &&
    (request.method === "PUT" || request.method === "POST")
  ) {
    context.operation = "register";
    const digest = await capabilityDigest(
      "installation",
      appID,
      readInstallationCapability(request),
    );
    const body = await readJsonObject(
      request,
      request.method === "PUT"
        ? ["installationID", "expectedRevision", "policy"]
        : ["installationID"],
    );
    const installationID = requireInstallationID(
      String(body.installationID ?? ""),
    );
    const result =
      request.method === "PUT"
        ? await channel.stub.updateDeliveryPolicy(
            installationID,
            digest,
            requireRevision(body.expectedRevision),
            requirePolicy(body.policy),
          )
        : await channel.stub.deliveryPolicy(installationID, digest);
    return result.ok
      ? ok(
          {
            revision: result.revision,
            ...("policy" in result ? { policy: result.policy } : {}),
          },
          { outcome: "accepted", httpStatus: 200 },
        )
      : mutationFailure(result);
  }

  if (
    (resource === "events/cancel" || resource === "events/consume") &&
    request.method === "POST"
  ) {
    context.operation = "publish";
    const consume = resource === "events/consume";
    const body = await readJsonObject(
      request,
      consume ? ["installationID", "ids"] : ["ids", "replacement"],
    );
    const cancellation = requireCancellation(
      consume ? { ids: body.ids } : body,
    );
    const controlID = requireIdempotencyKey(request);
    const createdAt = requireEventCreatedAt(request);
    const result = await channel.stub.cancelNotifications({
      appID,
      controlID,
      cancellation,
      fingerprint: JSON.stringify([createdAt, cancellation]),
      ...(consume
        ? {
            installationID: requireInstallationID(
              String(body.installationID ?? ""),
            ),
            installationDigest: await capabilityDigest(
              "installation",
              appID,
              readInstallationCapability(request),
            ),
          }
        : {}),
    });
    return result.ok
      ? ok({ accepted: true }, { outcome: "accepted", httpStatus: 200 })
      : mutationFailure(result);
  }

  if (resource === "device" && request.method === "PUT") {
    context.operation = "register";
    const installationDigest = await capabilityDigest(
      "installation",
      appID,
      readInstallationCapability(request),
    );
    const body = await readJsonObject(request, [
      "installationID",
      "deviceToken",
    ]);
    const result = await channel.stub.registerDevice(
      requireInstallationID(String(body.installationID ?? "")),
      requireDeviceToken(body.deviceToken),
      installationDigest,
    );
    if (!result.ok) return mutationFailure(result);
    const status = result.created ? 201 : 200;
    return ok(
      { registered: true },
      {
        outcome: result.created
          ? "registered"
          : result.tokenReplaced
            ? "token_replaced"
            : "already_registered",
        httpStatus: status,
        operationDelta: result.registrationDelta,
        tokenReplacementCount: result.tokenReplaced ? 1 : 0,
      },
      status,
    );
  }

  if (resource === "device" && request.method === "DELETE") {
    context.operation = "unregister";
    const installationDigest = await capabilityDigest(
      "installation",
      appID,
      readInstallationCapability(request),
    );
    const body = await readJsonObject(request, ["installationID"]);
    const result = await channel.stub.unregisterDevice(
      requireInstallationID(String(body.installationID ?? "")),
      installationDigest,
    );
    if (!result.ok) return mutationFailure(result);
    return ok(
      { unregistered: true },
      {
        outcome: result.removed ? "unregistered" : "already_unregistered",
        httpStatus: 200,
        operationDelta: result.registrationDelta,
      },
    );
  }

  if (resource === "events" && request.method === "POST") {
    context.operation = "publish";
    const idempotencyKey = requireIdempotencyKey(request);
    const clientCreatedAt = requireEventCreatedAt(request);
    const body = await readJsonObject(request, [
      "event",
      "data",
      "excludeInstallationID",
      "options",
    ]);
    const event = requireEventName(body.event);
    const { data, dataJSON } = requireEventData(body.data);
    const excludeInstallationID =
      body.excludeInstallationID === undefined
        ? undefined
        : requireInstallationID(String(body.excludeInstallationID));
    const excludeInstallationCapabilityDigest = excludeInstallationID
      ? await capabilityDigest(
          "installation",
          appID,
          readInstallationCapability(request),
        )
      : undefined;
    const options = requireOptions(body.options, app);
    buildPayload(app, event, data, options, { notificationID: idempotencyKey });
    const fingerprint = await requestFingerprint(
      event,
      dataJSON,
      clientCreatedAt,
      excludeInstallationID,
      JSON.stringify(options),
    );
    const result = await channel.stub.publish({
      app,
      appID,
      clientCreatedAt,
      dataJSON,
      options,
      event,
      ...(excludeInstallationID ? { excludeInstallationID } : {}),
      ...(excludeInstallationCapabilityDigest
        ? { excludeInstallationCapabilityDigest }
        : {}),
      fingerprint,
      idempotencyKey,
    });
    if (!result.ok) return mutationFailure(result);

    return finishPublication(env, app, appID, event, channel, result);
  }

  if (resource === "channel" && request.method === "DELETE") {
    context.operation = "close_channel";
    emptyBodyOnly(request);
    const adminDigest = await capabilityDigest(
      "admin",
      appID,
      readAdminCapability(request),
    );
    const result = await channel.stub.closeChannel(adminDigest);
    if (!result.ok) return mutationFailure(result);
    return ok(
      { closed: true },
      {
        outcome: result.alreadyClosed ? "already_closed" : "closed",
        httpStatus: 200,
        operationDelta: result.alreadyClosed ? 0 : 1,
      },
    );
  }

  throw new HttpError(404, "not_found", "Not found");
}

async function finishPublication(
  env: Env,
  app: AppConfig,
  appID: string,
  event: string,
  channel: { stub: DurableObjectStub<ChannelObject> },
  result: PublishSuccess,
): Promise<Completed> {
  let deliveryDetails: DeliveryResult | undefined;
  if (result.mode === "direct" && result.pendingBatchIDs.length === 1) {
    deliveryDetails = await channel.stub.deliverBatch(
      result.eventID,
      result.pendingBatchIDs[0] ?? 0,
      app,
    );
    if (deliveryDetails.retryable) {
      await enqueueBatches(
        env,
        appID,
        channel.stub.id.toString(),
        result.eventID,
        result.pendingBatchIDs,
      );
      await channel.stub.markEnqueued(result.eventID, result.pendingBatchIDs);
    }
  } else if (result.pendingBatchIDs.length > 0) {
    await enqueueBatches(
      env,
      appID,
      channel.stub.id.toString(),
      result.eventID,
      result.pendingBatchIDs,
    );
    await channel.stub.markEnqueued(result.eventID, result.pendingBatchIDs);
  }

  const responseState =
    deliveryDetails && !deliveryDetails.retryable && !deliveryDetails.held
      ? "completed"
      : result.state;
  const responseStatus =
    result.mode === "queued" ||
    deliveryDetails?.retryable ||
    responseState !== "completed"
      ? 202
      : 200;
  return ok(
    {
      eventID: result.eventID,
      deliveryMode:
        deliveryDetails?.retryable || deliveryDetails?.held
          ? "queued"
          : result.mode,
      state: responseState,
    },
    {
      outcome: "accepted",
      httpStatus: responseStatus,
      event,
      idempotency: result.idempotency,
      targetCount: result.idempotency === "new" ? result.targetCount : 0,
      ...(deliveryDetails
        ? {
            acceptedCount: deliveryDetails.accepted,
            failedCount: deliveryDetails.failed,
            invalidTokenRemovalCount: deliveryDetails.invalidRemoved,
            apnsReason: deliveryDetails.apnsReason,
            apnsReasonCounts: deliveryDetails.apnsReasonCounts,
            apnsStatus: deliveryDetails.apnsStatus,
            ...(deliveryDetails.apnsRequestID
              ? { apnsRequestID: deliveryDetails.apnsRequestID }
              : {}),
            apnsLatencyTotalMs: deliveryDetails.apnsLatencyTotalMs,
            apnsLatencyMaxMs: deliveryDetails.apnsLatencyMaxMs,
          }
        : {}),
    },
    responseStatus,
  );
}

export function environmentConsistent(env: Env): boolean {
  return (
    (env.APNS_ENVIRONMENT === "development" ||
      env.APNS_ENVIRONMENT === "production") &&
    env.APNS_KEY_ENVIRONMENT === env.APNS_ENVIRONMENT &&
    env.APP_ATTEST_ENVIRONMENT === env.APNS_ENVIRONMENT
  );
}

export function runtimeConfigurationConsistent(env: Env): boolean {
  if (!environmentConsistent(env)) return false;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(env.SERVICE_VERSION)) return false;
  return (
    env.APNS_ENVIRONMENT !== "production" ||
    (env.SERVICE_VERSION !== "local" && env.SERVICE_VERSION !== "unset")
  );
}

export async function runtimeReady(env: Env): Promise<boolean> {
  if (!runtimeConfigurationConsistent(env)) return false;
  if (
    !/^[A-Z0-9]{10}$/.test(env.APNS_KEY_ID) ||
    !/^[A-Z0-9]{10}$/.test(env.DEVICECHECK_KEY_ID) ||
    !/^[A-Z0-9]{10}$/.test(env.APNS_TEAM_ID) ||
    typeof env.APP_ATTEST_ROOT_CERT_PEM !== "string" ||
    !/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(
      env.APP_ATTEST_ROOT_CERT_PEM.trim(),
    )
  ) {
    return false;
  }
  try {
    await Promise.all([
      callShared(env, "", "health", {}),
      channelReference(env.LOG_CORRELATION_KEY, "readiness"),
      getProviderToken(env.APNS_TEAM_ID, env.APNS_KEY_ID, env.APNS_KEY_P8),
      getProviderToken(
        env.APNS_TEAM_ID,
        env.DEVICECHECK_KEY_ID,
        env.DEVICECHECK_KEY_P8,
      ),
    ]);
    return true;
  } catch {
    return false;
  }
}

async function resolveChannel(
  request: Request,
  env: Env,
  context: RequestContext,
  appID: string,
): Promise<{
  capability: string;
  name: string;
  stub: DurableObjectStub<ChannelObject>;
}> {
  const capability = readCapability(request);
  const name = await deriveChannelName(appID, capability);
  await attachChannelReference(context, env.LOG_CORRELATION_KEY, name);
  return {
    capability,
    name,
    stub: env.CHANNELS.get(env.CHANNELS.idFromName(name)),
  };
}

async function provisioningStub(
  env: Env,
  app: AppConfig,
  appID: string,
  keyID: string,
): Promise<DurableObjectStub<ProvisioningObject>> {
  const shard = await provisioningShard(
    appID,
    keyID,
    app.provisioning.shardCount,
  );
  const name = `${appID}:v${app.provisioning.shardVersion}:${shard
    .toString(16)
    .padStart(2, "0")}`;
  return env.PROVISIONING.get(env.PROVISIONING.idFromName(name));
}

export async function provisioningShard(
  appID: string,
  keyID: string,
  shardCount: number,
): Promise<number> {
  if (
    !/^[a-z0-9_]{1,64}$/.test(appID) ||
    !Number.isInteger(shardCount) ||
    shardCount < 1 ||
    shardCount > 65_536
  ) {
    throw new AppAttestVerificationError();
  }
  const keyBytes = decodeAppleKeyIDForShard(keyID);
  const appBytes = new TextEncoder().encode(`${appID}\0`);
  const input = new Uint8Array(appBytes.byteLength + keyBytes.byteLength);
  input.set(appBytes);
  input.set(keyBytes, appBytes.byteLength);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  let shard = 0;
  for (const byte of digest) {
    shard = (shard * 256 + byte) % shardCount;
  }
  return shard;
}

async function enqueueBatches(
  env: Env,
  appID: string,
  channelID: string,
  eventID: string,
  batchIDs: number[],
): Promise<void> {
  for (let offset = 0; offset < batchIDs.length; offset += 100) {
    await env.DELIVERY_QUEUE.sendBatch(
      batchIDs.slice(offset, offset + 100).map((batchID) => ({
        body: { appID, channelID, eventID, batchID },
      })),
    );
  }
}

function mutationFailure(result: {
  ok: false;
  code:
    | "not_found"
    | "rate_limited"
    | "idempotency_conflict"
    | "credential_conflict";
  retryAfter?: number;
}): Completed {
  if (result.code === "rate_limited") {
    return error(429, "rate_limited", "Too many requests", "rate_limited", {
      "retry-after": String(result.retryAfter ?? 1),
    });
  }
  if (result.code === "idempotency_conflict") {
    return error(
      409,
      "idempotency_conflict",
      "Idempotency key was already used",
      "idempotency_conflict",
    );
  }
  if (result.code === "credential_conflict") {
    return error(
      409,
      "conflict",
      "Request conflicts with existing state",
      "conflict",
    );
  }
  return error(404, "not_found", "Not found", "authentication_rejected");
}

function provisioningFailure(result: {
  ok: false;
  code:
    | "invalid_attestation"
    | "build_not_allowed"
    | "rate_limited"
    | "verification_unavailable"
    | "enrollment_required";
  buildPolicyId?: string;
  registered?: boolean;
  retryAfter?: number;
}): Completed {
  if (result.code === "enrollment_required")
    return error(
      409,
      "enrollment_required",
      "Fresh app enrollment required",
      "attestation_rejected",
    );
  if (result.code === "build_not_allowed") {
    return {
      response: json(
        {
          error: {
            code: result.code,
            message: "App build not allowed",
            buildPolicyId: result.buildPolicyId,
            registered: result.registered,
          },
        },
        403,
      ),
      details: { outcome: "attestation_rejected", httpStatus: 403 },
    };
  }
  if (result.code === "verification_unavailable")
    return error(
      503,
      "unavailable",
      "Service unavailable",
      "attestation_unavailable",
    );
  return result.code === "rate_limited"
    ? error(429, "rate_limited", "Too many requests", "rate_limited", {
        "retry-after": String(result.retryAfter ?? 1),
      })
    : error(404, "not_found", "Not found", "attestation_rejected");
}

function handleError(value: unknown): Completed {
  if (
    value instanceof AuthenticationError ||
    value instanceof AppAttestVerificationError
  ) {
    return error(404, "not_found", "Not found", "authentication_rejected");
  }
  if (value instanceof HttpError) {
    return error(
      value.status,
      value.code,
      value.message,
      value.status === 404 ? "not_found" : "validation_rejected",
      value.retryAfter
        ? { "retry-after": String(value.retryAfter) }
        : undefined,
    );
  }
  return error(500, "internal_error", "Internal error", "internal_error");
}

function ok(
  body: object,
  details: LogDetails,
  status = 200,
  headers?: Record<string, string>,
): Completed {
  return { response: json(body, status, headers), details };
}

function error(
  status: number,
  code: string,
  message: string,
  outcome: string,
  headers?: Record<string, string>,
): Completed {
  return {
    response: json({ error: { code, message } }, status, headers),
    details: { outcome, httpStatus: status },
  };
}

function json(
  value: object,
  status: number,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

function withSecurityHeaders(response: Response, requestID: string): Response {
  const wrapped = new Response(response.body, response);
  wrapped.headers.set("cache-control", "no-store");
  wrapped.headers.set("referrer-policy", "no-referrer");
  wrapped.headers.set("strict-transport-security", "max-age=31536000");
  wrapped.headers.set("x-content-type-options", "nosniff");
  wrapped.headers.set("x-frame-options", "DENY");
  wrapped.headers.set("x-request-id", requestID);
  return wrapped;
}

async function provisioningBindingDigest(
  appID: string,
  environment: string,
  channelCapability: string,
  adminCapability: string,
): Promise<string> {
  const channelDigest = await capabilityValueDigest(channelCapability);
  const adminDigest = await capabilityValueDigest(adminCapability);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      [
        "apnw-provision-binding-v1",
        "PUT",
        "provision_channel",
        environment,
        appID,
        channelDigest,
        adminDigest,
      ].join("\n"),
    ),
  );
  return toHex(new Uint8Array(digest));
}

async function requestFingerprint(
  event: string,
  dataJSON: string,
  clientCreatedAt: number,
  excludeInstallationID?: string,
  optionsJSON?: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        event,
        dataJSON,
        clientCreatedAt,
        excludeInstallationID ?? null,
        ...(optionsJSON && optionsJSON !== "{}" ? [optionsJSON] : []),
      ]),
    ),
  );
  return toHex(new Uint8Array(digest));
}

function readKeyID(value: unknown): string {
  try {
    return normalizeAppAttestKeyID(value);
  } catch {
    throw new HttpError(400, "invalid_request", "Invalid request");
  }
}

function decodeAppleKeyIDForShard(value: string): Uint8Array {
  try {
    const normalized = value
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(value.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(normalized), (character) =>
      character.charCodeAt(0),
    );
    if (bytes.byteLength !== 32) throw new Error("key");
    return bytes;
  } catch {
    throw new HttpError(400, "invalid_request", "Invalid request");
  }
}

function requireUUID(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  ) {
    throw new HttpError(400, "invalid_request", "Invalid request");
  }
  return value;
}

function retryDelay(attempts: number): number {
  return Math.min(300, 2 ** Math.min(attempts, 8));
}

function queueContext(env: Env, appID?: string): RequestContext {
  return {
    ...(appID ? { appID } : {}),
    deployment: env.APNS_ENVIRONMENT,
    operation: "queue_delivery",
    requestID: crypto.randomUUID(),
    serviceVersion: env.SERVICE_VERSION,
    startedAt: Date.now(),
  };
}

function isDeliveryQueueMessage(value: unknown): value is DeliveryQueueMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<DeliveryQueueMessage>;
  return (
    typeof candidate.appID === "string" &&
    /^[a-z0-9_]{1,64}$/.test(candidate.appID) &&
    typeof candidate.channelID === "string" &&
    /^[0-9a-f]{64}$/.test(candidate.channelID) &&
    typeof candidate.eventID === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      candidate.eventID,
    ) &&
    Number.isInteger(candidate.batchID) &&
    (candidate.batchID ?? -1) >= 0
  );
}

function emitTelemetry(
  env: Env,
  context: RequestContext,
  details: LogDetails,
): void {
  try {
    writeCompletionLog(context, details, parseSampleRate(env.LOG_SAMPLE_RATE));
  } catch {
    telemetryWarning(context, "completion_log_failed");
  }
  try {
    writeMetric(env, context, {
      outcome: details.outcome,
      httpStatus: details.httpStatus,
      ...(details.event ? { event: details.event } : {}),
      ...(details.apnsReason ? { apnsReason: details.apnsReason } : {}),
      ...(details.idempotency ? { idempotency: details.idempotency } : {}),
      targetCount: details.targetCount,
      acceptedCount: details.acceptedCount,
      failedCount: details.failedCount,
      invalidTokenRemovalCount: details.invalidTokenRemovalCount,
      apnsLatencyTotalMs: details.apnsLatencyTotalMs,
      apnsLatencyMaxMs: details.apnsLatencyMaxMs,
      registrationDelta: details.operationDelta,
      tokenReplacementCount: details.tokenReplacementCount,
    });
  } catch {
    telemetryWarning(context, "analytics_write_failed");
  }
  try {
    writeApnsReasonMetrics(env, context, details.apnsReasonCounts);
  } catch {
    telemetryWarning(context, "analytics_write_failed");
  }
}

async function attachChannelReference(
  context: RequestContext,
  hmacSecret: string,
  channelName: string,
): Promise<void> {
  try {
    context.channelRef = await channelReference(hmacSecret, channelName);
  } catch {
    telemetryWarning(context, "channel_reference_failed");
  }
}

function telemetryWarning(
  context: RequestContext,
  outcome:
    | "analytics_write_failed"
    | "channel_reference_failed"
    | "completion_log_failed",
): void {
  try {
    console.warn({
      schema: 1,
      level: "warn",
      operation: "telemetry",
      outcome,
      requestID: context.requestID,
    });
  } catch {
    // Telemetry must never alter request or delivery behavior.
  }
}

// Bind only this named entrypoint to the operator-facing backend. There is no
// HTTP route for sending to recipient IDs, and possession of an ID grants no access.
export class NotificationSender extends WorkerEntrypoint<Env> {
  configuration() {
    if (!runtimeConfigurationConsistent(this.env))
      throw new Error("Service unavailable");
    return {
      environment: this.env.APNS_ENVIRONMENT,
      apps: Object.entries(apps as Readonly<Record<string, AppConfig>>).map(
        ([appID, app]) => ({
          appID,
          title: app.notificationFallback.title,
          interruptionLevels: [
            "passive",
            "active",
            ...(app.notificationCapabilities?.timeSensitive
              ? ["time-sensitive"]
              : []),
            ...(app.notificationCapabilities?.criticalAlerts
              ? ["critical"]
              : []),
          ],
        }),
      ),
    };
  }

  async cancel(request: Request): Promise<Response> {
    const context = queueContext(this.env);
    context.operation = "publish";
    let completed: Completed;
    try {
      if (!runtimeConfigurationConsistent(this.env))
        throw new HttpError(503, "misconfigured", "Service unavailable");
      if (request.method !== "POST")
        throw new HttpError(405, "invalid_request", "POST required");
      const body = await readJsonObject(request, [
        "appID",
        "environment",
        "recipientID",
        "ids",
        "replacement",
      ]);
      const appID = typeof body.appID === "string" ? body.appID : "";
      if (body.environment !== this.env.APNS_ENVIRONMENT)
        throw new HttpError(
          409,
          "environment_mismatch",
          "Notification environment does not match",
        );
      if (
        !getApp(appID) ||
        typeof body.recipientID !== "string" ||
        !/^[0-9a-f]{64}$/.test(body.recipientID)
      )
        throw new HttpError(404, "not_found", "Not found");
      const senderSubject = request.headers.get("x-notification-actor") ?? "";
      if (!/^[A-Za-z0-9._:@-]{1,200}$/.test(senderSubject))
        throw new HttpError(
          400,
          "invalid_request",
          "Verified sender subject required",
        );
      const cancellation = requireCancellation({
        ...(body.ids === undefined ? {} : { ids: body.ids }),
        ...(body.replacement === undefined
          ? {}
          : { replacement: body.replacement }),
      });
      const createdAt = requireEventCreatedAt(request);
      const stub = this.env.CHANNELS.get(
        this.env.CHANNELS.idFromString(body.recipientID),
      );
      const result = await stub.cancelNotifications({
        appID,
        senderSubject,
        cancellation,
        controlID: requireIdempotencyKey(request),
        fingerprint: JSON.stringify([createdAt, cancellation]),
      });
      context.appID = appID;
      completed = result.ok
        ? ok({ accepted: true }, { outcome: "accepted", httpStatus: 200 })
        : mutationFailure(result);
    } catch (error) {
      completed = handleError(error);
    }
    emitTelemetry(this.env, context, completed.details);
    return withSecurityHeaders(completed.response, context.requestID);
  }

  async send(request: Request): Promise<Response> {
    const env = this.env;
    const context = queueContext(env);
    context.operation = "publish";
    let completed: Completed;
    try {
      if (!runtimeConfigurationConsistent(env)) {
        throw new HttpError(503, "misconfigured", "Service unavailable");
      }
      if (request.method !== "POST")
        throw new HttpError(405, "invalid_request", "POST required");
      const body = await readJsonObject(request, [
        "appID",
        "environment",
        "recipientID",
        "event",
        "data",
        "options",
      ]);
      if (body.environment !== env.APNS_ENVIRONMENT) {
        throw new HttpError(
          409,
          "environment_mismatch",
          "Notification environment does not match",
        );
      }
      const appID = typeof body.appID === "string" ? body.appID : "";
      const app = getApp(appID);
      if (
        !Object.hasOwn(apps, appID) ||
        !app ||
        typeof body.recipientID !== "string" ||
        !/^[0-9a-f]{64}$/.test(body.recipientID)
      ) {
        throw new HttpError(404, "not_found", "Not found");
      }
      const senderSubject = request.headers.get("x-notification-actor") ?? "";
      if (!/^[A-Za-z0-9._:@-]{1,200}$/.test(senderSubject)) {
        throw new HttpError(
          400,
          "invalid_request",
          "Verified sender subject required",
        );
      }
      context.appID = appID;
      const event = requireEventName(body.event);
      const { data, dataJSON } = requireEventData(body.data);
      const options = requireOptions(body.options, app);
      const idempotencyKey = requireIdempotencyKey(request);
      buildPayload(app, event, data, options, {
        notificationID: idempotencyKey,
      });
      const clientCreatedAt = requireEventCreatedAt(request);
      const fingerprint = await requestFingerprint(
        event,
        dataJSON,
        clientCreatedAt,
        undefined,
        JSON.stringify(options),
      );
      let recipient: DurableObjectId;
      try {
        recipient = env.CHANNELS.idFromString(body.recipientID);
      } catch {
        throw new HttpError(404, "not_found", "Not found");
      }
      const stub = env.CHANNELS.get(recipient);
      const result = await stub.publishInbox({
        options,
        app,
        appID,
        event,
        dataJSON,
        clientCreatedAt,
        fingerprint,
        idempotencyKey,
        senderSubject,
      });
      completed = result.ok
        ? await finishPublication(env, app, appID, event, { stub }, result)
        : mutationFailure(result);
    } catch (error) {
      completed = handleError(error);
    }
    emitTelemetry(env, context, completed.details);
    return withSecurityHeaders(completed.response, context.requestID);
  }
}
