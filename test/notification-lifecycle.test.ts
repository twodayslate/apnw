import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apps, type AppConfig } from "../src/apps";
import {
  encodeBase64Url,
  capabilityDigest,
  deriveChannelName,
} from "../src/auth";
import {
  DEFAULT_POLICY,
  type DeliveryPolicy,
  type NotificationOptions,
} from "../src/notification";
import type { ApnsPayload } from "../src/apns/payload";
import worker from "../src/index";
import { clearProviderTokenCache } from "../src/apns/jwt";

const appID = "chain_of_custody";
const app = apps[appID];
const secret = () =>
  encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
const overnight = {
  start: "22:00",
  end: "08:00",
  timeZone: "America/New_York",
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()));
  clearProviderTokenCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function fixture(count = 1, inbox = false) {
  let clock = Date.parse("2026-12-23T04:00:00Z");
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const capability = secret(),
    installationCapability = secret();
  const digest = await capabilityDigest(
    "installation",
    appID,
    installationCapability,
  );
  const stub = env.CHANNELS.get(
    env.CHANNELS.idFromName(await deriveChannelName(appID, capability)),
  );
  cleanups.push(() => stub.closeChannel("a".repeat(64)));
  const installations = Array.from({ length: count }, secret);
  if (inbox)
    await stub.provisionInbox({
      appID,
      adminDigest: "a".repeat(64),
      installationID: installations[0]!,
      installationDigest: digest,
      deviceToken: "12345678",
    });
  else {
    await stub.provision("a".repeat(64));
    for (const [i, id] of installations.entries())
      await stub.registerDevice(
        id,
        (i + 1).toString(16).padStart(8, "0"),
        digest,
      );
  }
  const payloads: ApnsPayload[] = [],
    headers: Headers[] = [];
  const fetcher = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)));
      headers.push(new Headers(init?.headers));
      return new Response(null, { status: 200 });
    },
  );
  vi.stubGlobal("fetch", fetcher);
  const setPolicy = async (policy: Partial<DeliveryPolicy>, index = 0) => {
    const current = await stub.deliveryPolicy(installations[index]!, digest);
    if (!current.ok) throw new Error("policy unavailable");
    return stub.updateDeliveryPolicy(
      installations[index]!,
      digest,
      current.revision,
      { ...DEFAULT_POLICY, ...policy },
    );
  };
  const publish = async (
    options: NotificationOptions = {},
    id = crypto.randomUUID(),
    senderSubject = "operator-1",
    config: AppConfig = app,
  ) => {
    const input = {
      app: config,
      appID,
      event: "check.request",
      dataJSON: '{"record":"opaque"}',
      clientCreatedAt: clock,
      fingerprint: JSON.stringify([id, options]),
      idempotencyKey: id,
      options,
    };
    const result = inbox
      ? await stub.publishInbox({ ...input, senderSubject })
      : await stub.publish(input);
    expect(result.ok).toBe(true);
    return id;
  };
  const cancel = (
    cancellation: {
      ids?: string[];
      replacement?: { key: string; revision: number };
    },
    senderSubject?: string,
  ) =>
    stub.cancelNotifications({
      appID,
      controlID: crypto.randomUUID(),
      fingerprint: JSON.stringify(cancellation),
      cancellation,
      ...(senderSubject ? { senderSubject } : {}),
    });
  const advance = (ms: number) => {
    clock += ms;
  };
  return {
    stub,
    installations,
    capability,
    installationCapability,
    digest,
    payloads,
    headers,
    fetcher,
    setPolicy,
    publish,
    cancel,
    advance,
    now: () => clock,
  };
}

describe("durable notification lifecycle", () => {
  it("cancels a held request before morning without reviving it on retry", async () => {
    const f = await fixture();
    await f.setPolicy({ quietHours: overnight });
    const id = await f.publish({ expiresAt: "2026-12-24T04:00:00Z" });
    expect(await f.stub.deliverBatch(id, 0, app)).toMatchObject({
      held: true,
      retryable: false,
    });
    expect(await f.cancel({ ids: [id] })).toEqual({ ok: true });
    await f.publish({ expiresAt: "2026-12-24T04:00:00Z" }, id);
    f.advance(10 * 3600000);
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("atomically replaces revisions and ignores old publishes and old cancellation retries", async () => {
    const f = await fixture();
    const old = await f.publish({
      replacement: { key: "request", revision: 1 },
    });
    const latest = await f.publish({
      replacement: { key: "request", revision: 3 },
    });
    const late = await f.publish({
      replacement: { key: "request", revision: 2 },
      supersedes: [latest],
    });
    await f.cancel({ replacement: { key: "request", revision: 2 } });
    await Promise.all(
      [old, late, latest].map((id) => f.stub.deliverBatch(id, 0, app)),
    );
    expect(f.payloads.map((p) => p.apnw.notificationID)).toEqual([latest]);
  });
  it("retains cancellation before arrival and makes duplicate controls safe", async () => {
    const f = await fixture();
    const id = crypto.randomUUID(),
      controlID = crypto.randomUUID();
    const control = {
      appID,
      controlID,
      fingerprint: "same",
      cancellation: { ids: [id] },
    };
    expect(await f.stub.cancelNotifications(control)).toEqual({ ok: true });
    expect(await f.stub.cancelNotifications(control)).toEqual({ ok: true });
    expect(
      await f.stub.cancelNotifications({ ...control, fingerprint: "changed" }),
    ).toMatchObject({ ok: false, code: "idempotency_conflict" });
    await f.publish({}, id);
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
    await f.cancel({ replacement: { key: "absent", revision: 4 } });
    const future = await f.publish({
      replacement: { key: "absent", revision: 3 },
    });
    await f.stub.deliverBatch(future, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("keeps disabled categories retired after re-enabling and rejects competing policy writes", async () => {
    const f = await fixture();
    await f.setPolicy({ quietHours: overnight });
    const id = await f.publish({ category: "comments" });
    expect(
      await f.stub.updateDeliveryPolicy(
        f.installations[0]!,
        f.digest,
        0,
        DEFAULT_POLICY,
      ),
    ).toMatchObject({ ok: false });
    expect(
      await f.stub.updateDeliveryPolicy(
        f.installations[0]!,
        "wrong",
        1,
        DEFAULT_POLICY,
      ),
    ).toMatchObject({ ok: false, code: "not_found" });
    await f.setPolicy({ categories: ["checks"] });
    await f.setPolicy({});
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("consumes only the authenticated installation even when it is muted", async () => {
    const f = await fixture(2);
    const id = await f.publish();
    await f.setPolicy({ enabled: false });
    expect(
      await f.stub.cancelNotifications({
        appID,
        controlID: crypto.randomUUID(),
        fingerprint: "consume",
        cancellation: { ids: [id] },
        installationID: f.installations[0],
        installationDigest: f.digest,
      }),
    ).toEqual({ ok: true });
    await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(1);
    expect(f.headers[0]?.get("apns-expiration")).toBe(
      String(Math.floor((f.now() + 3600000) / 1000)),
    );
  });
  it("rechecks a held delivery after timezone edits and preserves its absolute expiry", async () => {
    const f = await fixture();
    await f.setPolicy({ quietHours: overnight });
    const id = await f.publish({
      expiresAt: "2026-12-24T04:00:00Z",
      transportPriority: 5,
    });
    expect(await f.stub.deliverBatch(id, 0, app)).toMatchObject({ held: true });
    await f.setPolicy({ quietHours: { ...overnight, timeZone: "Asia/Tokyo" } });
    f.advance(1000);
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.headers[0]?.get("apns-expiration")).toBe(
      String(Date.parse("2026-12-24T04:00:00Z") / 1000),
    );
    expect(f.headers[0]?.get("apns-priority")).toBe("5");
  });
  it("never sends expired or all-day held work, including after a long outage", async () => {
    const f = await fixture();
    await f.setPolicy({ quietHours: { ...overnight, end: "22:00" } });
    const id = await f.publish();
    expect(await f.stub.deliverBatch(id, 0, app)).toMatchObject({ held: true });
    f.advance(3 * 86400000);
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("builds bounded reference summaries while grouping preserves individual alerts", async () => {
    const f = await fixture();
    const ids = [];
    for (let i = 0; i < 18; i++)
      ids.push(
        await f.publish({
          threadID: "notes",
          coalesce: { key: "comments", mode: "digest", windowSeconds: 60 },
        }),
      );
    expect(await f.stub.deliverBatch(ids[0]!, 0, app)).toMatchObject({
      held: true,
    });
    f.advance(61000);
    for (const id of ids) await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(2);
    expect(f.payloads[0]?.apnw.summary?.events).toHaveLength(16);
    expect(f.payloads[1]?.apnw.summary?.events).toHaveLength(2);
    expect(f.payloads[0]?.apnw.data).toEqual({});
    expect(f.payloads[0]?.aps["thread-id"]).toBe("notes");
    const grouped = [
      await f.publish({ threadID: "notes" }),
      await f.publish({ threadID: "notes" }),
    ];
    for (const id of grouped) await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(4);
    expect(f.headers[2]?.get("apns-collapse-id")).not.toBe(
      f.headers[3]?.get("apns-collapse-id"),
    );
  });
  it("uses revision ordering for latest-only coalescing and a separate visual thread", async () => {
    const f = await fixture();
    const old = await f.publish({
      coalesce: {
        key: "latest",
        mode: "latest",
        windowSeconds: 60,
        revision: 1,
      },
      threadID: "requests",
    });
    const current = await f.publish({
      coalesce: {
        key: "latest",
        mode: "latest",
        windowSeconds: 60,
        revision: 2,
      },
      threadID: "requests",
    });
    f.advance(61000);
    await f.stub.deliverBatch(old, 0, app);
    await f.stub.deliverBatch(current, 0, app);
    expect(f.payloads.map((p) => p.apnw.notificationID)).toEqual([current]);
    expect(f.payloads[0]?.aps["thread-id"]).toBe("requests");
  });
  it("isolates cancellation and coalescing by channel and operator subject", async () => {
    const f = await fixture(1, true);
    const id = await f.publish({ replacement: { key: "x", revision: 1 } });
    await f.cancel(
      { ids: [id], replacement: { key: "x", revision: 3 } },
      "different-operator",
    );
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(await f.cancel({ ids: [id] })).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });
  it("preserves generation isolation after shared unregister and same-token registration", async () => {
    const f = await fixture();
    const id = await f.publish();
    await f.stub.unregisterDevice(f.installations[0]!, f.digest);
    await f.stub.registerDevice(f.installations[0]!, "00000001", f.digest);
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
    const generation = await runInDurableObject(
      f.stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ token_version: number }>("SELECT token_version FROM devices")
          .one().token_version,
    );
    expect(generation).toBe(2);
    expect(
      await f.stub.updateDeliveryPolicy(f.installations[0]!, f.digest, 0, {
        ...DEFAULT_POLICY,
        enabled: false,
      }),
    ).toMatchObject({ ok: false, code: "credential_conflict" });
  });
  it("persists held due times and integrates their wakeup with recovery and retention", async () => {
    const f = await fixture();
    await f.setPolicy({ quietHours: overnight });
    const id = await f.publish({ expiresAt: "2026-12-24T04:00:00Z" });
    await f.stub.deliverBatch(id, 0, app);
    const scheduled = await runInDurableObject(
      f.stub,
      async (_instance, state) => ({
        alarm: await state.storage.getAlarm(),
        row: state.storage.sql
          .exec<{
            next_due_at: number;
          }>("SELECT next_due_at FROM event_deliveries")
          .one(),
      }),
    );
    expect(scheduled.row.next_due_at).toBe(Date.parse("2026-12-23T13:00:00Z"));
    expect(scheduled.alarm).toBeLessThanOrEqual(scheduled.row.next_due_at);
    f.advance(10 * 3600000);
    await runInDurableObject(f.stub, (instance) => instance.alarm?.());
    const state = await runInDurableObject(
      f.stub,
      (_instance, ctx) =>
        ctx.storage.sql
          .exec<{ state: string }>("SELECT state FROM delivery_batches")
          .one().state,
    );
    expect(state).toBe("enqueued");
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).toHaveBeenCalledOnce();
  });
  it("rechecks quiet-hour and expiry boundaries on provider authentication retry", async () => {
    const f = await fixture();
    await f.setPolicy({
      quietHours: { start: "04:01", end: "04:10", timeZone: "UTC" },
    });
    const id = await f.publish();
    f.fetcher.mockImplementationOnce(async () => {
      f.advance(120000);
      return Response.json({ reason: "ExpiredProviderToken" }, { status: 403 });
    });
    expect(await f.stub.deliverBatch(id, 0, app)).toMatchObject({
      held: true,
      retryable: false,
    });
    expect(f.fetcher).toHaveBeenCalledOnce();
    await f.setPolicy({});
    const expiring = await f.publish({
      expiresAt: new Date(f.now() + 1000).toISOString(),
    });
    f.fetcher.mockClear();
    f.fetcher.mockImplementationOnce(async () => {
      f.advance(2000);
      return Response.json({ reason: "ExpiredProviderToken" }, { status: 403 });
    });
    expect(await f.stub.deliverBatch(expiring, 0, app)).toMatchObject({
      retryable: false,
      held: false,
    });
    expect(f.fetcher).toHaveBeenCalledOnce();
  });

  it("does not extend default expiration on a transient retry", async () => {
    const f = await fixture();
    const id = await f.publish();
    f.fetcher.mockImplementationOnce(async (_input, init) => {
      f.headers.push(new Headers(init?.headers));
      return Response.json({ reason: "ServiceUnavailable" }, { status: 503 });
    });
    await f.stub.deliverBatch(id, 0, app);
    f.advance(20000);
    await f.stub.deliverBatch(id, 0, app);
    expect(f.headers[0]?.get("apns-expiration")).toBe(
      f.headers[1]?.get("apns-expiration"),
    );
  });

  it("orders concurrent replacement and cancellation without reviving an older revision", async () => {
    const f = await fixture();
    const newer = crypto.randomUUID(),
      older = crypto.randomUUID();
    await Promise.all([
      f.publish({ replacement: { key: "concurrent", revision: 3 } }, newer),
      f.publish({ replacement: { key: "concurrent", revision: 2 } }, older),
      f.cancel({ replacement: { key: "concurrent", revision: 2 } }),
    ]);
    await Promise.all(
      [newer, older].map((id) => f.stub.deliverBatch(id, 0, app)),
    );
    expect(f.payloads.map((p) => p.apnw.notificationID)).toEqual([newer]);
  });

  it("bounds recovery turns without replacing the remaining outbox wakeup", async () => {
    const f = await fixture();
    f.advance(2 * 86400000);
    const id = await f.publish();
    await runInDurableObject(f.stub, (_instance, state) => {
      for (let batch = 1; batch <= 101; batch++)
        state.storage.sql.exec(
          "INSERT INTO delivery_batches(idempotency_key, batch_id, state, updated_at) VALUES (?, ?, 'pending', ?)",
          id,
          batch,
          f.now() - 20000,
        );
    });
    await runInDurableObject(f.stub, (instance) => instance.alarm?.());
    const result = await runInDurableObject(
      f.stub,
      async (_instance, state) => ({
        pending: state.storage.sql
          .exec<{
            count: number;
          }>(
            "SELECT COUNT(*) AS count FROM delivery_batches WHERE state = 'pending'",
          )
          .one().count,
        alarm: await state.storage.getAlarm(),
      }),
    );
    expect(result.pending).toBe(2);
    expect(result.alarm).toBeLessThanOrEqual(f.now() + 10000);
  });

  it("downgrades an unavailable urgent level without keeping its quiet-hour exception", async () => {
    const f = await fixture();
    await f.setPolicy({
      quietHours: overnight,
      allowedInterruptionLevels: ["passive", "active", "critical"],
      urgentExceptions: ["critical"],
    });
    const id = await f.publish(
      { interruptionLevel: "critical", sound: { criticalVolume: 1 } },
      crypto.randomUUID(),
      "operator-1",
      {
        ...app,
        notificationCapabilities: { timeSensitive: true, criticalAlerts: true },
      },
    );
    expect(await f.stub.deliverBatch(id, 0, app)).toMatchObject({ held: true });
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("applies identical category policy to direct, queued, and retried submissions", async () => {
    const f = await fixture(21);
    for (let i = 0; i < 21; i++)
      await f.setPolicy({ categories: ["checks"] }, i);
    const id = await f.publish({ category: "comments" });
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
    const allowed = await f.publish({ category: "checks" });
    f.fetcher.mockImplementation(async () =>
      Response.json({ reason: "ServiceUnavailable" }, { status: 503 }),
    );
    expect(await f.stub.deliverBatch(allowed, 0, app)).toMatchObject({
      retryable: true,
    });
    for (let i = 0; i < 21; i++) await f.setPolicy({ enabled: false }, i);
    f.fetcher.mockClear();
    await f.stub.deliverBatch(allowed, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("notification HTTP contract", () => {
  it("binds options into idempotency and authenticates policy and consumption", async () => {
    const f = await fixture();
    const call = (
      resource: string,
      body: unknown,
      installation = f.installationCapability,
      key = crypto.randomUUID(),
      method = "POST",
    ) =>
      worker.fetch(
        new Request(`https://test/v1/apps/${appID}/${resource}`, {
          method,
          headers: {
            authorization: `Bearer ${f.capability}`,
            "x-installation-authorization": `Bearer ${installation}`,
            "content-type": "application/json",
            "idempotency-key": key,
            "event-created-at": new Date(f.now()).toISOString(),
          },
          body: JSON.stringify(body),
        }),
        env,
      );
    const id = crypto.randomUUID();
    expect(
      (
        await call(
          "events",
          { event: "check.request", options: { threadID: "x" } },
          undefined,
          id,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "events",
          { event: "check.request", options: { threadID: "y" } },
          undefined,
          id,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await call(
          "device/policy",
          { installationID: f.installations[0] },
          secret(),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "device/policy",
          {
            installationID: f.installations[0],
            expectedRevision: 0,
            policy: { ...DEFAULT_POLICY, enabled: false },
          },
          undefined,
          undefined,
          "PUT",
        )
      ).status,
    ).toBe(200);
    expect(
      await (
        await call("events/consume", {
          installationID: f.installations[0],
          ids: [id],
        })
      ).json(),
    ).toEqual({ accepted: true });
    expect(await (await call("events/cancel", { ids: [id] })).json()).toEqual({
      accepted: true,
    });
  });
  it("accepts options and cancellation through the trusted sender only", async () => {
    const f = await fixture(1, true);
    const sender = (
      exports as unknown as {
        NotificationSender: {
          send(r: Request): Promise<Response>;
          cancel(r: Request): Promise<Response>;
        };
      }
    ).NotificationSender;
    const request = (body: unknown) =>
      new Request("https://sender.internal", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-notification-actor": "operator-1",
          "idempotency-key": crypto.randomUUID(),
          "event-created-at": new Date(f.now()).toISOString(),
        },
        body: JSON.stringify({
          appID,
          environment: "development",
          recipientID: f.stub.id.toString(),
          ...(body as object),
        }),
      });
    const response = await sender.send(
      request({
        event: "check.request",
        options: { interruptionLevel: "passive", threadID: "support" },
      }),
    );
    expect(response.status).toBe(200);
    expect(f.payloads[0]?.aps["interruption-level"]).toBe("passive");
    expect(
      await (
        await sender.cancel(request({ ids: [crypto.randomUUID()] }))
      ).json(),
    ).toEqual({ accepted: true });
  });
});
