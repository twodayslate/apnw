import { removeDeliveryPolicySchema } from "./schema-fixture";
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apps } from "../src/apps";
import {
  capabilityDigest,
  deriveChannelName,
  encodeBase64Url,
} from "../src/auth";
import { inboxBindingDigest } from "../src/inbox";
import { CHANNEL_SCHEMA } from "../src/channel/schema";

const appID = "chain_of_custody";
const app = apps[appID];
const sender = (
  exports as unknown as {
    NotificationSender: { send(request: Request): Promise<Response> };
  }
).NotificationSender;
const secret = () =>
  encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));

async function inbox(fromSchema2 = false) {
  const capability = secret();
  const stub = env.CHANNELS.get(
    env.CHANNELS.idFromName(await deriveChannelName(appID, capability)),
  );
  if (fromSchema2) {
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(CHANNEL_SCHEMA);
      removeDeliveryPolicySchema(state.storage.sql);
      state.storage.sql.exec("DROP TABLE private_inbox");
      state.storage.sql.exec("ALTER TABLE events DROP COLUMN sender_subject");
      state.storage.sql.exec(
        "UPDATE schema_metadata SET version = 2 WHERE singleton = 1",
      );
    });
  }
  const registration = {
    appID,
    installationID: secret(),
    deviceToken: "aabbccdd",
    installationDigest: await capabilityDigest("installation", appID, secret()),
    adminDigest: await capabilityDigest("admin", appID, secret()),
  };
  expect(await stub.provisionInbox(registration)).toEqual({
    ok: true,
    alreadyProvisioned: false,
  });
  return { stub, registration, capability };
}

function send(
  recipientID: string,
  overrides: Record<string, unknown> = {},
  idempotencyKey = crypto.randomUUID(),
) {
  return sender.send(
    new Request("https://sender.internal", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-notification-actor": "operator-123",
        "idempotency-key": idempotencyKey,
        "event-created-at": new Date().toISOString(),
      },
      body: JSON.stringify({
        appID,
        environment: "development",
        recipientID,
        event: "support.update",
        data: {},
        ...overrides,
      }),
    }),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("private notification inboxes", () => {
  it("keeps the owner reserved through unregister and token rotation", async () => {
    const { stub, registration } = await inbox();
    expect(
      await stub.registerDevice(
        secret(),
        "11223344",
        registration.installationDigest,
      ),
    ).toEqual({ ok: false, code: "not_found" });
    expect(
      await stub.publish({
        app,
        appID,
        event: "support.update",
        clientCreatedAt: Date.now(),
        fingerprint: "a",
        idempotencyKey: crypto.randomUUID(),
      }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(await stub.provision(registration.adminDigest)).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(
      (await stub.provisionInbox({ ...registration, deviceToken: "11223344" }))
        .ok,
    ).toBe(true);
    expect(
      (
        await stub.unregisterDevice(
          registration.installationID,
          registration.installationDigest,
        )
      ).ok,
    ).toBe(true);
    expect(
      await stub.provisionInbox({
        ...registration,
        installationDigest: "0".repeat(64),
      }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(
      await stub.provisionInbox({ ...registration, installationID: secret() }),
    ).toEqual({ ok: false, code: "not_found" });
    expect((await stub.provisionInbox(registration)).ok).toBe(true);
    const count = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT COUNT(*) AS count FROM devices").one(),
    );
    expect(count).toEqual({ count: 1 });
    const versions = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec(
          "SELECT token_version, last_token_version FROM devices JOIN private_inbox USING (installation_id)",
        )
        .one(),
    );
    expect(versions).toEqual({ token_version: 3, last_token_version: 3 });
  });

  it("never converts an existing collaboration channel into a personal inbox", async () => {
    const { registration } = await inbox();
    const stub = env.CHANNELS.get(env.CHANNELS.idFromName(crypto.randomUUID()));
    await stub.provision(registration.adminDigest);
    expect(await stub.provisionInbox(registration)).toEqual({
      ok: false,
      code: "not_found",
    });
  });

  it.each([
    { removal: "unregister", deviceToken: "aabbccdd", fromSchema2: true },
    { removal: "unregister", deviceToken: "11223344", fromSchema2: false },
    { removal: "APNs cleanup", deviceToken: "aabbccdd", fromSchema2: false },
    { removal: "APNs cleanup", deviceToken: "11223344", fromSchema2: false },
  ])(
    "does not revive queued deliveries after $removal with token $deviceToken",
    async ({ removal, deviceToken, fromSchema2 }) => {
      const { stub, registration } = await inbox(fromSchema2);
      const publish = async () => {
        const eventID = crypto.randomUUID();
        expect(
          (
            await stub.publishInbox({
              app,
              appID,
              event: "support.update",
              clientCreatedAt: Date.now(),
              fingerprint: eventID,
              idempotencyKey: eventID,
              senderSubject: "operator-123",
            })
          ).ok,
        ).toBe(true);
        return eventID;
      };
      const oldEventID = await publish();
      const fetcher = vi.fn(
        async (_input: RequestInfo | URL) =>
          new Response(null, { status: 200 }),
      );
      vi.stubGlobal("fetch", fetcher);
      if (removal === "unregister") {
        expect(
          await stub.unregisterDevice(
            registration.installationID,
            registration.installationDigest,
          ),
        ).toMatchObject({ ok: true, removed: true });
      } else {
        fetcher.mockImplementationOnce(async () =>
          Response.json(
            {
              reason: "Unregistered",
              timestamp: Date.now() + 1_000,
            },
            { status: 410 },
          ),
        );
        const cleanupEventID = await publish();
        expect(await stub.deliverBatch(cleanupEventID, 0, app)).toMatchObject({
          invalidRemoved: 1,
        });
        fetcher.mockClear();
      }
      const retained = await runInDurableObject(
        stub,
        (_instance, state) =>
          state.storage.sql.exec("SELECT COUNT(*) AS count FROM devices").one()
            .count,
      );
      expect(retained).toBe(0);
      expect(
        (await stub.provisionInbox({ ...registration, deviceToken })).ok,
      ).toBe(true);
      expect(
        (await stub.provisionInbox({ ...registration, deviceToken })).ok,
      ).toBe(true);
      expect(await stub.deliverBatch(oldEventID, 0, app)).toMatchObject({
        accepted: 0,
        retryable: false,
      });
      expect(fetcher).not.toHaveBeenCalled();
      const newEventID = await publish();
      expect(await stub.deliverBatch(newEventID, 0, app)).toMatchObject({
        accepted: 1,
      });
      expect(fetcher).toHaveBeenCalledOnce();
      expect(String(fetcher.mock.calls[0]?.[0])).toContain(
        `/3/device/${deviceToken}`,
      );
      const versions = await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec(
            "SELECT token_version, last_token_version FROM devices JOIN private_inbox USING (installation_id)",
          )
          .one(),
      );
      expect(versions).toEqual({ token_version: 2, last_token_version: 2 });
    },
  );

  it("keeps pending deliveries valid for a repeated token callback", async () => {
    const { stub, registration } = await inbox();
    const eventID = crypto.randomUUID();
    await stub.publishInbox({
      app,
      appID,
      event: "support.update",
      clientCreatedAt: Date.now(),
      fingerprint: eventID,
      idempotencyKey: eventID,
      senderSubject: "operator-123",
    });
    expect((await stub.provisionInbox(registration)).ok).toBe(true);
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetcher);
    expect(await stub.deliverBatch(eventID, 0, app)).toMatchObject({
      accepted: 1,
      failed: 0,
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("sends only to the selected inbox and retains an audit record without credentials", async () => {
    const first = await inbox();
    const second = await inbox();
    await second.stub.provisionInbox({
      ...second.registration,
      deviceToken: "11223344",
    });
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (request: Request | string) => {
      requests.push(typeof request === "string" ? request : request.url);
      return new Response(null, { status: 200 });
    });
    const eventID = crypto.randomUUID();
    const response = await send(first.stub.id.toString(), {}, eventID);
    expect(response.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("/3/device/aabbccdd");
    const audit = await runInDurableObject(first.stub, (_instance, state) =>
      state.storage.sql
        .exec("SELECT sender_subject, event_name FROM events")
        .one(),
    );
    expect(audit).toEqual({
      sender_subject: "operator-123",
      event_name: "support.update",
    });
    // Exact retries must preserve the original timestamp as well as the UUID.
    const stored = await runInDurableObject(first.stub, (_instance, state) =>
      state.storage.sql
        .exec<{
          client_created_at: number;
        }>("SELECT client_created_at FROM events")
        .one(),
    );
    const retry = new Request("https://sender.internal", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-notification-actor": "operator-123",
        "idempotency-key": eventID,
        "event-created-at": new Date(stored.client_created_at).toISOString(),
      },
      body: JSON.stringify({
        appID,
        environment: "development",
        recipientID: first.stub.id.toString(),
        event: "support.update",
        data: {},
      }),
    });
    expect((await sender.send(retry)).status).toBe(200);
    expect(requests).toHaveLength(1);
  });

  it("rejects wrong apps, environments, shared channels, and revoked registrations", async () => {
    const { stub, registration } = await inbox();
    expect((await send("0".repeat(64))).status).toBe(404);
    expect((await send(stub.id.toString(), { appID: "unknown" })).status).toBe(
      404,
    );
    expect(
      (await send(stub.id.toString(), { environment: "production" })).status,
    ).toBe(409);
    const shared = env.CHANNELS.get(
      env.CHANNELS.idFromName(crypto.randomUUID()),
    );
    await shared.provision(registration.adminDigest);
    expect((await send(shared.id.toString())).status).toBe(404);
    await stub.unregisterDevice(
      registration.installationID,
      registration.installationDigest,
    );
    expect((await send(stub.id.toString())).status).toBe(404);
  });

  it("binds every registration field into the App Attest transaction", async () => {
    const input = {
      appID,
      environment: "development",
      channelCapability: secret(),
      administratorCapability: secret(),
      installationCapability: secret(),
      installationID: secret(),
      deviceToken: "aabbccdd",
    };
    const digest = await inboxBindingDigest(input);
    for (const key of Object.keys(input) as Array<keyof typeof input>) {
      const changed =
        key.endsWith("Capability") || key === "installationID"
          ? secret()
          : input[key] + "1";
      expect(await inboxBindingDigest({ ...input, [key]: changed })).not.toBe(
        digest,
      );
    }
  });
});
