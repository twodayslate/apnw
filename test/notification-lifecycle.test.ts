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
import { buildPayload, type ApnsPayload } from "../src/apns/payload";
import worker from "../src/index";
import { clearProviderTokenCache } from "../src/apns/jwt";
import type { ChannelObject } from "../src/channel/ChannelObject";

const appID = "chain_of_custody";
const app = apps[appID];
const secret = () =>
  encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
const overnight = {
  start: "22:00",
  end: "08:00",
  timeZone: "America/New_York",
};
// Keep platform alarms ahead of real time while the fixture controls civil time.
const fixtureStart = Date.UTC(new Date().getUTCFullYear() + 1, 11, 23, 4);
const fixtureExpiry = new Date(fixtureStart + 86400000).toISOString();

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()));
  clearProviderTokenCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function fixture(count = 1, inbox = false) {
  let clock = fixtureStart;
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
    const id = await f.publish({ expiresAt: fixtureExpiry });
    expect(await f.stub.deliverBatch(id, 0, app)).toMatchObject({
      held: true,
      retryable: false,
    });
    expect(await f.cancel({ ids: [id] })).toEqual({ ok: true });
    await f.publish({ expiresAt: fixtureExpiry }, id);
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
      expiresAt: fixtureExpiry,
      transportPriority: 5,
    });
    expect(await f.stub.deliverBatch(id, 0, app)).toMatchObject({ held: true });
    await f.setPolicy({ quietHours: { ...overnight, timeZone: "Asia/Tokyo" } });
    f.advance(1000);
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.headers[0]?.get("apns-expiration")).toBe(
      String(Date.parse(fixtureExpiry) / 1000),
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
  it("keeps digest collapse identities separate from individual replacement keys", async () => {
    const f = await fixture();
    const coalesce: NotificationOptions["coalesce"] = {
      keys: ["record", "project"], mode: "digest", windowSeconds: 60,
    };
    const first = await f.publish({ coalesce, replacement: { key: "a", revision: 1 } });
    const peer = await f.publish({ coalesce, replacement: { key: "b", revision: 1 } });
    f.advance(61000);
    await f.stub.deliverBatch(first, 0, app);
    await f.stub.deliverBatch(peer, 0, app);
    expect(f.payloads[0]?.apnw.summary?.events.map((ref) => ref.id).sort()).toEqual([first, peer].sort());

    for (const [key, revision] of [["a", 2], ["a", 3], ["b", 2]] as const) {
      const id = await f.publish({ coalesce, replacement: { key, revision } });
      f.advance(61000);
      await f.stub.deliverBatch(id, 0, app);
    }
    expect(f.payloads).toHaveLength(4);
    expect(f.payloads.slice(1).every((payload) => payload.apnw.summary === undefined)).toBe(true);
    const collapseIDs = f.headers.map((headers) => headers.get("apns-collapse-id"));
    expect(collapseIDs[0]).not.toBe(collapseIDs[1]);
    expect(collapseIDs[0]).not.toBe(collapseIDs[3]);
    expect(collapseIDs[1]).toBe(collapseIDs[2]);
    expect(collapseIDs[1]).not.toBe(collapseIDs[3]);
  });
  it("prefers the leader's first eligible key and delivers overlapping members once", async () => {
    const f = await fixture();
    const first = await f.publish({ coalesce: { keys: ["record:1", "project:42"], mode: "digest", windowSeconds: 60 } });
    const specific = await f.publish({ coalesce: { key: "record:1", mode: "digest", windowSeconds: 60 } });
    const broad = await f.publish({ coalesce: { keys: ["record:2", "project:42"], mode: "digest", windowSeconds: 60 } });
    const project = await f.publish({ coalesce: { key: "project:42", mode: "digest", windowSeconds: 60 } });
    f.advance(61000);
    for (const id of [first, broad, specific, project, first, broad])
      await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(2);
    expect(f.payloads.map((p) => p.apnw.summary?.key)).toEqual(["record:1", "project:42"]);
    expect(f.payloads.flatMap((p) => p.apnw.summary!.events.map((ref) => ref.id)).sort()).toEqual([first, specific, broad, project].sort());
  });
  it("falls back to a shared project key across different record keys", async () => {
    const f = await fixture();
    const first = await f.publish({ coalesce: { keys: ["record:1", "project:42"], mode: "digest", windowSeconds: 60 } });
    const second = await f.publish({ coalesce: { keys: ["record:2", "project:42"], mode: "digest", windowSeconds: 60 } });
    f.advance(61000);
    await Promise.all([first, second].map((id) => f.stub.deliverBatch(id, 0, app)));
    expect(f.payloads).toHaveLength(1);
    expect(f.payloads[0]?.apnw.summary?.key).toBe("project:42");
    expect(f.payloads[0]?.apnw.summary?.events.map((ref) => ref.id).sort()).toEqual([first, second].sort());
  });
  it("does not merge unrelated groups through a bridging event", async () => {
    const f = await fixture();
    const first = await f.publish({ coalesce: { key: "a", mode: "digest", windowSeconds: 60 } });
    const bridge = await f.publish({ coalesce: { keys: ["a", "b"], mode: "digest", windowSeconds: 60 } });
    const last = await f.publish({ coalesce: { key: "b", mode: "digest", windowSeconds: 60 } });
    f.advance(61000);
    await Promise.all([first, bridge, last].map((id) => f.stub.deliverBatch(id, 0, app)));
    expect(f.payloads).toHaveLength(2);
    expect(f.payloads[0]?.apnw.summary?.key).toBe("a");
    expect(f.payloads[0]?.apnw.summary?.events.map((ref) => ref.id).sort()).toEqual([first, bridge].sort());
    expect(f.payloads[1]?.apnw.notificationID).toBe(last);
    expect(f.payloads[1]?.apnw.summary).toBeUndefined();
  });
  it("filters incompatible members before the bounded candidate limit", async () => {
    const f = await fixture();
    const first = await f.publish({ category: "checks", coalesce: { keys: ["record", "project"], mode: "digest", windowSeconds: 60 } });
    for (let i = 0; i < 16; i++) {
      f.advance(1);
      await f.publish({ category: "comments", coalesce: { key: "record", mode: "digest", windowSeconds: 60 } });
    }
    f.advance(1);
    const compatible = await f.publish({ category: "checks", coalesce: { key: "record", mode: "digest", windowSeconds: 60 } });
    await f.publish({ category: "checks", coalesce: { key: "project", mode: "digest", windowSeconds: 60 } });
    f.advance(61000);
    await f.stub.deliverBatch(first, 0, app);
    expect(f.payloads[0]?.apnw.summary?.key).toBe("record");
    expect(f.payloads[0]?.apnw.summary?.events.map((ref) => ref.id).sort()).toEqual([first, compatible].sort());
  });
  it("applies cancellation, consumption, expiry, and quiet hours to every membership", async () => {
    const f = await fixture(2);
    await f.setPolicy({ quietHours: overnight }, 0);
    await f.setPolicy({ quietHours: overnight }, 1);
    const options: NotificationOptions = { expiresAt: fixtureExpiry, coalesce: { keys: ["a", "b"], mode: "digest", windowSeconds: 60 } };
    const first = await f.publish(options);
    const peer = await f.publish({ expiresAt: fixtureExpiry, coalesce: { key: "b", mode: "digest", windowSeconds: 60 } });
    const cancelled = await f.publish(options);
    const expired = await f.publish({ ...options, expiresAt: new Date(f.now() + 30000).toISOString() });
    expect(await f.stub.deliverBatch(first, 0, app)).toMatchObject({ held: true });
    await f.stub.cancelNotifications({ appID, controlID: crypto.randomUUID(), fingerprint: "consume", cancellation: { ids: [first] }, installationID: f.installations[0]!, installationDigest: f.digest });
    await f.cancel({ ids: [cancelled] });
    f.advance(10 * 3600000);
    for (const id of [first, peer, cancelled, expired]) await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(2);
    const references = f.payloads.flatMap((p) => p.apnw.summary?.events.map((ref) => ref.id) ?? [p.apnw.notificationID!]);
    expect(references.filter((id) => id === first)).toHaveLength(1);
    expect(references.filter((id) => id === peer)).toHaveLength(2);
    expect(references).not.toContain(cancelled);
    expect(references).not.toContain(expired);
    expect(f.payloads.find((p) => p.apnw.summary)?.apnw.summary?.key).toBe("b");
  });
  it("keeps multi-key digests isolated by inbox sender", async () => {
    const f = await fixture(1, true);
    const options: NotificationOptions = { coalesce: { keys: ["record", "project"], mode: "digest", windowSeconds: 60 } };
    const first = await f.publish(options);
    const otherSender = await f.publish(options, crypto.randomUUID(), "operator-2");
    const peer = await f.publish({ coalesce: { key: "project", mode: "digest", windowSeconds: 60 } });
    f.advance(61000);
    for (const id of [first, peer, otherSender]) await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(2);
    expect(f.payloads[0]?.apnw.summary?.events.map((ref) => ref.id).sort()).toEqual([first, peer].sort());
    expect(f.payloads[1]?.apnw.notificationID).toBe(otherSender);
    expect(f.payloads[1]?.apnw.summary).toBeUndefined();
  });
  it("retries transient overlapping groups without duplicating accepted members", async () => {
    const f = await fixture();
    const first = await f.publish({ coalesce: { key: "a", mode: "digest", windowSeconds: 60 } });
    const bridge = await f.publish({ coalesce: { keys: ["a", "b"], mode: "digest", windowSeconds: 60 } });
    const last = await f.publish({ coalesce: { key: "b", mode: "digest", windowSeconds: 60 } });
    f.advance(61000);
    f.fetcher.mockImplementationOnce(async (_input, init) => {
      f.payloads.push(JSON.parse(String(init?.body)));
      return Response.json({ reason: "ServiceUnavailable" }, { status: 503 });
    });
    expect(await f.stub.deliverBatch(first, 0, app)).toMatchObject({ retryable: true });
    for (const id of [first, bridge, last, first, bridge, last]) await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(3);
    expect(f.payloads.slice(1).flatMap((p) => p.apnw.summary?.events.map((ref) => ref.id) ?? [p.apnw.notificationID!]).sort()).toEqual([first, bridge, last].sort());
  });
  it.each(["network error", "timeout"])(
    "does not regroup ambiguously submitted members after a %s",
    async (failure) => {
      const f = await fixture(2);
      const first = await f.publish({ coalesce: { key: "a", mode: "digest", windowSeconds: 60 } });
      const bridge = await f.publish({ coalesce: { keys: ["a", "b"], mode: "digest", windowSeconds: 60 } });
      const last = await f.publish({ coalesce: { key: "b", mode: "digest", windowSeconds: 60 } });
      f.advance(61000);
      f.fetcher.mockImplementationOnce(async (_input, init) => {
        // The request reached APNs, but its response was lost.
        f.payloads.push(JSON.parse(String(init?.body)));
        throw failure === "timeout"
          ? new DOMException("Response timed out", "TimeoutError")
          : new TypeError("Response connection lost");
      });
      expect(await f.stub.deliverBatch(first, 0, app)).toMatchObject({
        accepted: 1,
        failed: 1,
        retryable: false,
      });
      for (const id of [last, bridge, first]) await f.stub.deliverBatch(id, 0, app);
      f.advance(3600001);
      await runInDurableObject(f.stub, (instance) => instance.alarm?.());
      for (const id of [bridge, first, last]) await f.stub.deliverBatch(id, 0, app);

      expect(f.payloads).toHaveLength(4);
      const references = f.payloads.flatMap((p) => p.apnw.summary?.events.map((ref) => ref.id) ?? [p.apnw.notificationID!]);
      expect(references.sort()).toEqual([first, first, bridge, bridge, last, last].sort());
      const statuses = await runInDurableObject(f.stub, (_instance, state) =>
        state.storage.sql.exec<{ idempotency_key: string; installation_id: string; status: string }>(
          "SELECT idempotency_key, installation_id, status FROM event_deliveries",
        ).toArray(),
      );
      expect(statuses.filter((row) => row.idempotency_key === first).map((row) => row.status).sort()).toEqual(["accepted", "unknown"]);
      for (const installation of f.installations)
        expect(statuses.find((row) => row.idempotency_key === bridge && row.installation_id === installation)?.status).toBe(
          statuses.find((row) => row.idempotency_key === first && row.installation_id === installation)?.status,
        );
    },
  );
  it("prunes digest memberships with completed events and clears them on close", async () => {
    const f = await fixture();
    const options: NotificationOptions = { coalesce: { keys: ["record", "project"], mode: "digest", windowSeconds: 60 } };
    const ids = [await f.publish(options), await f.publish(options)];
    f.advance(61000);
    for (const id of ids) await f.stub.deliverBatch(id, 0, app);
    f.advance(8 * 86400000);
    await f.publish({ coalesce: { key: "fresh", mode: "digest", windowSeconds: 60 } });
    expect(await runInDurableObject(f.stub, (_instance, state) => state.storage.sql.exec("SELECT digest_key FROM notification_digest_keys").toArray())).toEqual([{ digest_key: "fresh" }]);
    await f.stub.closeChannel("a".repeat(64));
    expect(await runInDurableObject(f.stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS count FROM notification_digest_keys").one())).toEqual({ count: 0 });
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
  it.each([
    { inbox: false, cleanup: false },
    { inbox: false, cleanup: true },
    { inbox: true, cleanup: false },
    { inbox: true, cleanup: true },
  ])("restores owner policy atomically after removal: %j", async ({ inbox, cleanup }) => {
    const f = await fixture(1, inbox);
    const policy = {
      ...DEFAULT_POLICY,
      categories: ["checks"],
      quietHours: { start: "04:01", end: "05:00", timeZone: "UTC" },
    };
    await f.setPolicy(policy);
    if (cleanup) {
      f.fetcher.mockImplementationOnce(async () => Response.json(
        { reason: "Unregistered", timestamp: f.now() + 1000 },
        { status: 410 },
      ));
      const id = await f.publish({ category: "checks" });
      expect(await f.stub.deliverBatch(id, 0, app)).toMatchObject({ invalidRemoved: 1 });
    } else {
      await f.stub.unregisterDevice(f.installations[0]!, f.digest);
    }
    expect(await f.stub.deliveryPolicy(f.installations[0]!, f.digest)).toMatchObject({ ok: false });
    if (inbox)
      await f.stub.provisionInbox({ appID, adminDigest: "a".repeat(64), installationID: f.installations[0]!, installationDigest: f.digest, deviceToken: "12345678" });
    else
      await f.stub.registerDevice(f.installations[0]!, "00000001", f.digest);
    expect(await f.stub.deliveryPolicy(f.installations[0]!, f.digest)).toEqual({ ok: true, revision: 2, policy });
    f.fetcher.mockClear();
    // Publish immediately after registration, before any policy write.
    const excluded = await f.publish({ category: "comments" });
    await f.stub.deliverBatch(excluded, 0, app);
    f.advance(120000);
    const quiet = await f.publish({ category: "checks" });
    expect(await f.stub.deliverBatch(quiet, 0, app)).toMatchObject({ held: true });
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(await f.stub.updateDeliveryPolicy(f.installations[0]!, f.digest, 1, DEFAULT_POLICY)).toMatchObject({ ok: false, code: "credential_conflict" });
  });
  it("preserves a disabled policy across unregistration", async () => {
    const f = await fixture();
    await f.setPolicy({ enabled: false });
    await f.stub.unregisterDevice(f.installations[0]!, f.digest);
    await f.stub.registerDevice(f.installations[0]!, "00000001", f.digest);
    const id = await f.publish();
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(await f.stub.deliveryPolicy(f.installations[0]!, f.digest)).toMatchObject({ policy: { enabled: false } });
  });
  it("rolls back the live policy if retaining its acknowledgment fails", async () => {
    const f = await fixture();
    await f.setPolicy({ enabled: false });
    await runInDurableObject(f.stub, async (instance, state) => {
      state.storage.sql.exec("CREATE TRIGGER reject_policy BEFORE UPDATE OF delivery_policy ON registration_generations BEGIN SELECT RAISE(ABORT, 'injected policy failure'); END");
      const channel = instance as unknown as ChannelObject;
      await expect(channel.updateDeliveryPolicy(f.installations[0]!, f.digest, 1, DEFAULT_POLICY)).rejects.toThrow("injected policy failure");
      state.storage.sql.exec("DROP TRIGGER reject_policy");
    });
    expect(await f.stub.deliveryPolicy(f.installations[0]!, f.digest)).toMatchObject({ revision: 1, policy: { enabled: false } });
    await f.stub.unregisterDevice(f.installations[0]!, f.digest);
    await f.stub.registerDevice(f.installations[0]!, "00000001", f.digest);
    expect(await f.stub.deliveryPolicy(f.installations[0]!, f.digest)).toMatchObject({ revision: 2, policy: { enabled: false } });
  });
  it.each(["different owner", "unknown legacy owner"])("holds a returning registration with %s until policy acknowledgment", async (scenario) => {
    const f = await fixture();
    await f.setPolicy({ categories: ["private"], quietHours: overnight });
    await f.stub.unregisterDevice(f.installations[0]!, f.digest);
    if (scenario === "unknown legacy owner")
      await runInDurableObject(f.stub, (_instance, state) => {
        state.storage.sql.exec("UPDATE registration_generations SET installation_capability_digest = '', delivery_policy = NULL");
      });
    const owner = scenario === "different owner" ? "new-owner" : f.digest;
    await f.stub.registerDevice(f.installations[0]!, "00000001", owner);
    const current = await f.stub.deliveryPolicy(f.installations[0]!, owner);
    expect(current).toEqual({ ok: true, revision: 2, policy: { ...DEFAULT_POLICY, enabled: false } });
    const held = await f.publish();
    await f.stub.deliverBatch(held, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(await f.stub.updateDeliveryPolicy(f.installations[0]!, owner, 2, DEFAULT_POLICY)).toEqual({ ok: true, revision: 3 });
    const allowed = await f.publish();
    await f.stub.deliverBatch(allowed, 0, app);
    expect(f.fetcher).toHaveBeenCalledOnce();
  });
  it("retires accepted work that cannot render instead of retrying the batch", async () => {
    const f = await fixture();
    const id = await f.publish();
    const changedApp = { ...app, notificationFallback: { title: "Update", body: "x".repeat(4096) } };
    expect(await f.stub.deliverBatch(id, 0, changedApp)).toMatchObject({ retryable: false, held: false });
    const persisted = await runInDurableObject(f.stub, (_instance, state) => ({
      event: state.storage.sql.exec("SELECT state FROM events").one(),
      batch: state.storage.sql.exec("SELECT state FROM delivery_batches").one(),
      delivery: state.storage.sql.exec("SELECT status, attempt_count FROM event_deliveries").one(),
    }));
    expect(persisted).toEqual({ event: { state: "completed" }, batch: { state: "completed" }, delivery: { status: "permanent", attempt_count: 0 } });
    await f.stub.deliverBatch(id, 0, app);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("splits digest envelopes to fit without losing excluded members", async () => {
    const f = await fixture();
    const config = { ...app, notificationFallback: { title: "Update", body: "x".repeat(3000) } };
    const ids: string[] = [];
    for (let i = 0; i < 18; i++)
      ids.push(await f.publish({ coalesce: { key: "digest", mode: "digest", windowSeconds: 60 } }, crypto.randomUUID(), "operator-1", config));
    f.advance(61000);
    for (const id of ids) await f.stub.deliverBatch(id, 0, config);
    expect(f.payloads[0]?.apnw.summary?.events.length).toBeLessThan(16);
    const delivered = f.payloads.flatMap((payload) => {
      expect(new TextEncoder().encode(JSON.stringify(payload)).byteLength).toBeLessThanOrEqual(4096);
      return payload.apnw.summary?.events.map((ref) => ref.id) ?? [payload.apnw.notificationID!];
    });
    expect(delivered.sort()).toEqual(ids.sort());
  });
  it("persists held due times and integrates their wakeup with recovery and retention", async () => {
    const f = await fixture();
    await f.setPolicy({ quietHours: overnight });
    const id = await f.publish({ expiresAt: fixtureExpiry });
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
    expect(scheduled.row.next_due_at).toBe(fixtureStart + 9 * 3600000);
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
  it.each([
    { hold: "coalescing", acknowledgmentDelay: 1000 },
    { hold: "quiet hours", acknowledgmentDelay: 61000 },
  ])("preserves queued $hold release times after a late producer acknowledgment", async ({ hold, acknowledgmentDelay }) => {
    const f = await fixture(21);
    if (hold === "quiet hours")
      for (let i = 0; i < f.installations.length; i++)
        await f.setPolicy({ quietHours: { start: "04:00", end: "04:01", timeZone: "UTC" } }, i);
    const releaseAt = f.now() + 60000;
    const id = await f.publish(hold === "coalescing" ? {
      coalesce: { key: "record", mode: "digest", windowSeconds: 60 },
    } : {});
    // Model a consumer completing before the producer's enqueue RPC arrives.
    expect(await f.stub.deliverBatch(id, 0, app)).toMatchObject({ held: true });
    expect(f.fetcher).not.toHaveBeenCalled();
    f.advance(acknowledgmentDelay);
    await f.stub.markEnqueued(id, [0]);
    const held = await runInDurableObject(f.stub, (_instance, state) => state.storage.sql.exec<{
      state: string; next_attempt_at: number;
    }>("SELECT state, next_attempt_at FROM delivery_batches").one());
    expect(held).toEqual({ state: "pending", next_attempt_at: releaseAt });
    if (f.now() < releaseAt) f.advance(releaseAt - f.now() + 1);
    await runInDurableObject(f.stub, (instance) => instance.alarm?.());
    expect(await runInDurableObject(f.stub, (_instance, state) => state.storage.sql.exec<{ state: string }>(
      "SELECT state FROM delivery_batches",
    ).one().state)).toBe("enqueued");
    await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(21);
  });
  it("preserves immediate policy wakeups after a late producer acknowledgment", async () => {
    const f = await fixture();
    await f.setPolicy({ quietHours: overnight });
    const id = await f.publish({ expiresAt: fixtureExpiry });
    await f.stub.deliverBatch(id, 0, app);
    f.advance(1000);
    await f.setPolicy({});
    await f.stub.markEnqueued(id, [0]);
    expect(await runInDurableObject(f.stub, (_instance, state) => state.storage.sql.exec<{ state: string }>(
      "SELECT state FROM delivery_batches",
    ).one().state)).toBe("pending");
    f.advance(10001);
    await runInDurableObject(f.stub, (instance) => instance.alarm?.());
    expect(await runInDurableObject(f.stub, (_instance, state) => state.storage.sql.exec<{ state: string }>(
      "SELECT state FROM delivery_batches",
    ).one().state)).toBe("enqueued");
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

  it.each([
    { expiring: "leader", boundary: "initial authentication" },
    { expiring: "peer", boundary: "initial authentication" },
    { expiring: "leader", boundary: "authentication retry" },
    { expiring: "peer", boundary: "authentication retry" },
  ])("preserves live digest members when the $expiring expires during $boundary", async ({ expiring, boundary }) => {
    const f = await fixture();
    const options: NotificationOptions = { coalesce: { key: "record", mode: "digest", windowSeconds: 60 } };
    const expiration = new Date(f.now() + 62000).toISOString();
    const first = await f.publish({ ...options, ...(expiring === "leader" ? { expiresAt: expiration } : {}) });
    const peer = await f.publish({ ...options, ...(expiring === "peer" ? { expiresAt: expiration } : {}) });
    const expired = expiring === "leader" ? first : peer;
    const live = expiring === "leader" ? peer : first;
    f.advance(61000);
    // A peer's queue message may still be in flight when the leader claims it.
    await runInDurableObject(f.stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE delivery_batches SET state = 'enqueued', updated_at = ?, next_attempt_at = ? WHERE idempotency_key = ?",
        f.now(),
        f.now() + 3600000,
        peer,
      );
    });
    if (boundary === "initial authentication") {
      const sign = crypto.subtle.sign.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, "sign").mockImplementationOnce(async (...args) => {
        const signature = await sign(...args);
        f.advance(2000);
        return signature;
      });
    } else {
      f.fetcher.mockImplementationOnce(async () => {
        f.advance(2000);
        return Response.json({ reason: "ExpiredProviderToken" }, { status: 403 });
      });
    }
    await f.stub.deliverBatch(first, 0, app);
    expect(f.fetcher).toHaveBeenCalledTimes(boundary === "initial authentication" ? 0 : 1);
    await f.stub.markEnqueued(live, [0]);
    const pending = await runInDurableObject(f.stub, async (_instance, state) => ({
      deliveries: state.storage.sql.exec<{ idempotency_key: string; status: string }>("SELECT idempotency_key, status FROM event_deliveries").toArray(),
      batches: state.storage.sql.exec<{ idempotency_key: string; state: string; next_attempt_at: number }>("SELECT idempotency_key, state, next_attempt_at FROM delivery_batches").toArray(),
      alarm: await state.storage.getAlarm(),
    }));
    expect(pending.deliveries.find((row) => row.idempotency_key === expired)?.status).toBe("permanent");
    expect(pending.deliveries.find((row) => row.idempotency_key === live)?.status).toBe("pending");
    expect(pending.batches.find((row) => row.idempotency_key === live)).toMatchObject({ state: "pending", next_attempt_at: f.now() });
    expect(pending.alarm).toBeLessThanOrEqual(f.now() + 10000);
    f.advance(10001);
    await runInDurableObject(f.stub, (instance) => instance.alarm?.());
    expect(await runInDurableObject(f.stub, (_instance, state) => state.storage.sql.exec<{ state: string }>(
      "SELECT state FROM delivery_batches WHERE idempotency_key = ?", live,
    ).one().state)).toBe("enqueued");
    for (const id of [expired, live, first, peer]) await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(1);
    expect(f.payloads[0]?.apnw).toMatchObject({ notificationID: live, data: { record: "opaque" } });
    expect(f.payloads[0]?.apnw.summary).toBeUndefined();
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
  it("canonicalizes duplicate digest keys and binds their preference order into idempotency", async () => {
    const f = await fixture();
    const id = crypto.randomUUID();
    const send = (keys: string[], key = id) => worker.fetch(new Request(`https://test/v1/apps/${appID}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${f.capability}`, "content-type": "application/json", "idempotency-key": key, "event-created-at": new Date(f.now()).toISOString() },
      body: JSON.stringify({ event: "check.request", options: { coalesce: { keys, mode: "digest", windowSeconds: 60 } } }),
    }), env);
    expect((await send(["record", "project", "record"])).status).toBe(202);
    expect((await send(["record", "project"])).status).toBe(202);
    expect((await send(["project", "record"])).status).toBe(409);
    expect((await send(["record", "other"])).status).toBe(409);
    expect((await send([], crypto.randomUUID())).status).toBe(400);
    expect(await runInDurableObject(f.stub, (_instance, state) => state.storage.sql.exec("SELECT digest_key FROM notification_digest_keys ORDER BY digest_key").toArray())).toEqual([{ digest_key: "project" }, { digest_key: "record" }]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each([
    { count: 1, inbox: false },
    { count: 21, inbox: false },
    { count: 1, inbox: true },
  ])("validates the final default envelope before accepting publication: %j", async ({ count, inbox }) => {
    const f = await fixture(count, inbox);
    const id = crypto.randomUUID();
    const overhead = new TextEncoder().encode(JSON.stringify(buildPayload(app, "check.request", { value: "" }, {}, { notificationID: id }))).byteLength;
    const value = "x".repeat(4096 - overhead);
    const publish = (padding: string) => {
      const request = new Request(`https://test/v1/apps/${appID}/events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${f.capability}`,
          "content-type": "application/json",
          "idempotency-key": id,
          "event-created-at": new Date(f.now()).toISOString(),
          "x-notification-actor": "operator-1",
        },
        body: JSON.stringify({
          event: "check.request",
          data: { value: padding },
          ...(inbox ? { appID, environment: "development", recipientID: f.stub.id.toString() } : {}),
        }),
      });
      return inbox
        ? (exports as unknown as { NotificationSender: { send(r: Request): Promise<Response> } }).NotificationSender.send(request)
        : worker.fetch(request, env);
    };
    expect((await publish(value + "x")).status).toBe(413);
    expect(await runInDurableObject(f.stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS count FROM events").one())).toEqual({ count: 0 });
    expect((await publish(value)).status).toBe(count === 1 ? 200 : 202);
    await f.stub.deliverBatch(id, 0, app);
    expect(f.payloads).toHaveLength(count);
    for (const payload of f.payloads) {
      expect(payload.aps["interruption-level"]).toBe("active");
      expect(new TextEncoder().encode(JSON.stringify(payload)).byteLength).toBe(4096);
    }
  });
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
