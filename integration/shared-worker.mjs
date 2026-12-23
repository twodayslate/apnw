import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, createPublicKey, sign, generateKeyPairSync } from "node:crypto";
import { readFile, readdir, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { Encoder } from "cbor-x";
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from "miniflare";
import { fixture, appId, appleAppId, receiptRootBase64 } from "./fixtures.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.resolve("@twodayslate/app-attest/worker"))));
await mkdir(".wrangler/integration", { recursive: true });
await build({
  // Substitute the receipt CA only in the generated integration bundle.
  plugins: [{
    name: "test-receipt-ca",
    setup(build) {
      build.onLoad({ filter: /receipt-root\.ts$/ }, () => ({
        contents: `export const receiptRootBase64 = ${JSON.stringify(receiptRootBase64)};`,
      }));
    },
  }],
  stdin: { resolveDir: process.cwd(), contents: `
    import handler, { ProvisioningObject, ChannelObject as BaseChannel } from "./src/index.ts";
    export { NotificationSender } from "./src/index.ts";
    export default handler;
    export class ChannelObject extends BaseChannel {
      restart() { this.ctx.abort("test restart"); }
      setClock(now) { Date.now = () => now; }
      deliveryState() { return this.ctx.storage.sql.exec("SELECT status, next_due_at FROM event_deliveries ORDER BY idempotency_key").toArray(); }
      digestMemberships() { return this.ctx.storage.sql.exec("SELECT idempotency_key, digest_key FROM notification_digest_keys ORDER BY idempotency_key, digest_key").toArray(); }
      failNextPublish() { this.ctx.storage.sql.exec("CREATE TRIGGER reject_delivery BEFORE INSERT ON event_deliveries BEGIN SELECT RAISE(ABORT, 'injected failure'); END"); }
      allowPublish() { this.ctx.storage.sql.exec("DROP TRIGGER reject_delivery"); }
    }
    export class TestProvisioningObject extends ProvisioningObject {
      policy(key) { return this.ctx.storage.sql.exec("SELECT fraud_status,assertion_counter FROM app_attest_keys WHERE key_id = ?",key).toArray()[0]; }
      markFraudError(key) { this.ctx.storage.sql.exec("UPDATE app_attest_keys SET fraud_status = 'error' WHERE key_id = ?",key); }
      hasChallenge(id) { return this.ctx.storage.sql.exec("SELECT 1 FROM challenges WHERE challenge_id = ?", id).toArray().length === 1; }
      challenges(key) { return this.ctx.storage.sql.exec("SELECT challenge_id, expires_at FROM challenges WHERE key_id = ?", key).toArray(); }
      restart() { this.ctx.abort("test restart"); }
      setClock(now) { Date.now = () => now; }
    }` },
  bundle: true, platform: "browser", format: "esm", target: "es2022", external: ["cloudflare:workers"], outfile: ".wrangler/integration/apnw.js",
});
await build({ entryPoints: [join(root, "src/index.ts")], bundle: true, platform: "node", format: "esm", target: "es2022",
  external: ["node:*"], outfile: ".wrangler/integration/attest.js" });
const sha256 = (data) => createHash("sha256").update(data).digest();
const keyRef = (keyId) => sha256(Buffer.from(keyId, "base64")).toString("hex");
function shardName(keyId) {
  const digest = sha256(Buffer.concat([Buffer.from(appId + "\0"), Buffer.from(keyId, "base64")]));
  let shard = 0;
  for (const byte of digest) shard = (shard * 256 + byte) % 256;
  return `${appId}:v1:${shard.toString(16).padStart(2, "0")}`;
}
const cap = Buffer.alloc(32, 1).toString("base64url"), admin = Buffer.alloc(32, 2).toString("base64url");
const capabilityHeaders = { Authorization: `Bearer ${cap}`, "X-Channel-Admin-Authorization": `Bearer ${admin}` };
const encoder = new Encoder({ useRecords: false });
function assertion(f, counter, payload, { flags = 0x40, extensions } = {}) {
  const authData = Buffer.concat([sha256(appleAppId), Buffer.alloc(5), extensions ? encoder.encode(extensions) : Buffer.alloc(0)]);
  authData[32] = flags;
  authData.writeUInt32BE(counter, 33);
  const nonce = sha256(Buffer.concat([authData, sha256(payload)]));
  return Buffer.from(encoder.encode({ signature: new Uint8Array(sign("sha256", nonce, f.keys.privateKey)), authenticatorData: new Uint8Array(authData) })).toString("base64");
}
const post = (worker, op, body) => worker.fetch(`https://app-attest/v1/${op}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ appId, audience: "gateway", ...body }),
});
async function withWorkers(run, { risk = 0, binding = "app-attest", historical = false, expiredReceipt = false, receiptStatus = 200 } = {}) {
  const f = await fixture(risk, { historical, expiredReceipt });
  f.receiptRequests = [];
  f.pushRequests = [];
  const provider = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" });
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: "apnw", scriptPath: ".wrangler/integration/apnw.js", modules: true, compatibilityDate: "2026-07-26",
    durableObjects: { CHANNELS: { className: "ChannelObject", useSQLite: true }, PROVISIONING: { className: "TestProvisioningObject", useSQLite: true } },
    queueProducers: { DELIVERY_QUEUE: "delivery-test" }, serviceBindings: binding ? { APP_ATTEST: binding } : {},
    bindings: { APNS_ENVIRONMENT: "development", APNS_KEY_ENVIRONMENT: "development", APP_ATTEST_ENVIRONMENT: "development", SERVICE_VERSION: "integration",
      APNS_KEY_ID: "TESTKEY123", APNS_TEAM_ID: "TESTTEAM12", APNS_KEY_P8: Buffer.from(provider).toString("base64"),
      DEVICECHECK_KEY_ID: "TESTDC1234", DEVICECHECK_KEY_P8: Buffer.from(provider).toString("base64"), APP_ATTEST_ROOT_CERT_PEM: f.root,
      LOG_CORRELATION_KEY: Buffer.alloc(32, 3).toString("base64url"), LOG_SAMPLE_RATE: "0" },
    outboundService: async (request) => {
      if (new URL(request.url).hostname === "api.sandbox.push.apple.com") {
        f.pushRequests.push({ url: request.url, body: await request.json() });
        return new Response(null, { status: 200 });
      }
      const body = await request.text();
      f.receiptRequests.push(body);
      if (request.method !== "POST" || request.url !== "https://data-development.appattest.apple.com/v1/attestationData" ||
          body !== f.initialReceipt) return new Response(null, { status: 400 });
      return new Response(f.receipt, { status: receiptStatus });
    },
  }, {
    name: "app-attest", scriptPath: ".wrangler/integration/attest.js", modules: true,
    compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "attest-integration" },
    bindings: { APP_ATTEST_APPS: JSON.stringify({ [appId]: { appleAppIds: [appleAppId], audiences: ["gateway", "apnw"],
      allowDevelopmentEnvironment: true } }) },
  }, {
    name: "notification-sender", modules: true, compatibilityDate: "2026-12-01",
    serviceBindings: { NOTIFICATIONS: { name: "apnw", entrypoint: "NotificationSender" } },
    script: "export default { fetch(request, env) { return env.NOTIFICATIONS.send(request); } };",
  }], log: new Log(LogLevel.ERROR) }));
  try {
    const db = await mf.getD1Database("DB", "app-attest");
    for (const file of (await readdir(join(root, "migrations"))).sort()) {
      for (const sql of (await readFile(join(root, "migrations", file), "utf8")).split(";")) if (sql.trim()) await db.prepare(sql).run();
    }
    const ns = await mf.getDurableObjectNamespace("PROVISIONING", "apnw");
    const stub = ns.get(ns.idFromName(shardName(f.keyId)));
    await db.prepare("INSERT INTO app_attest_keys VALUES (?1,?2,?3,?4,'development',0,CURRENT_TIMESTAMP)")
      .bind(appId, f.keyId, appleAppId, createPublicKey({ key: Buffer.from(f.spki, "base64"), format: "der", type: "spki" }).export({ format: "pem", type: "spki" })).run();
    await db.prepare("INSERT INTO app_attest_evidence (app_id,key_id,attestation,client_data_hash,attested_at) VALUES (?1,?2,?3,?4,?5)")
      .bind(appId, f.keyId, f.attestation, f.clientDataHash, f.attestedAt).run();
    await run(mf, f, db, stub);
  } finally { await mf.dispose(); }
}
const send = (mf, resource, body, headers = capabilityHeaders, method = "POST") => mf.dispatchFetch(`https://apnw.test/v1/apps/${appId}/${resource}`, {
  method, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
});
async function provision(mf, f, counter, { mutate = false, expectedRegistered = true, expectedServiceStatus = "ready", beforeSend, ...options } = {}) {
  const response = await send(mf, "app-attest/challenge", { keyID: f.keyId, purpose: "provision_channel" });
  assert.equal(response.status, 201, await response.clone().text());
  const challenge = await response.json();
  assert.equal(challenge.registered, expectedRegistered);
  assert.equal(challenge.serviceStatus, expectedServiceStatus);
  const binding = sha256(["apnw-provision-binding-v1", "PUT", "provision_channel", "development", appId,
    sha256(Buffer.from(cap, "base64url")).toString("hex"), sha256(Buffer.from(admin, "base64url")).toString("hex")].join("\n"));
  if (beforeSend) await beforeSend();
  return send(mf, "channel", { keyID: f.keyId, challengeID: challenge.challengeID,
    assertion: assertion(f, counter, Buffer.concat([Buffer.from(challenge.challenge, "base64url"), binding]), options) },
    mutate ? { ...capabilityHeaders, "X-Channel-Admin-Authorization": `Bearer ${Buffer.alloc(32, 4).toString("base64url")}` } : capabilityHeaders, "PUT");
}

async function enrollment(mf, f) {
  const start = await send(mf, "app-attest/challenge", { keyID: f.keyId, purpose: "attest_key" }, {});
  assert.equal(start.status, 201, await start.clone().text());
  const { challengeID, challenge, registered, buildPolicyId } = await start.json();
  assert.equal(registered, false);
  const body = { keyID: f.keyId, challengeID, attestationObject: f.attestation };
  return { challengeID, buildPolicyId, challenge: Buffer.from(challenge, "base64url").toString(),
    submit: () => send(mf, "app-attest/keys", body, {}) };
}

test("private inbox registration binds the token and supports only the trusted sender entrypoint", async () => {
  await withWorkers(async (mf, f) => {
    const installation = Buffer.alloc(32, 3).toString("base64url");
    const installationID = Buffer.alloc(32, 4).toString("base64url");
    const headers = { ...capabilityHeaders, "X-Installation-Authorization": `Bearer ${installation}` };
    let counter = 0;
    async function register(deviceToken, { mutateToken = false } = {}) {
      const response = await send(mf, "app-attest/challenge", {
        keyID: f.keyId, purpose: "provision_inbox", installationID, deviceToken,
      }, headers);
      assert.equal(response.status, 201, await response.clone().text());
      const challenge = await response.json();
      const binding = sha256(["apnw-inbox-binding-v1", "PUT", "provision_inbox", "development", appId,
        ...[cap, admin, installation].map(value => sha256(Buffer.from(value, "base64url")).toString("hex")),
        installationID, deviceToken].join("\n"));
      return send(mf, "inbox", {
        keyID: f.keyId, challengeID: challenge.challengeID, installationID,
        deviceToken: mutateToken ? "ffffffff" : deviceToken,
        assertion: assertion(f, ++counter, Buffer.concat([Buffer.from(challenge.challenge, "base64url"), binding])),
      }, headers, "PUT");
    }
    const registered = await register("aabbccdd");
    assert.equal(registered.status, 201, await registered.clone().text());
    const { recipientID } = await registered.json();
    assert.match(recipientID, /^[0-9a-f]{64}$/);
    const caller = await mf.getWorker("notification-sender");
    const notify = () => caller.fetch("https://sender.internal/send", {
      method: "POST", headers: { "content-type": "application/json", "x-notification-actor": "operator-123",
        "idempotency-key": crypto.randomUUID(), "event-created-at": new Date().toISOString() },
      body: JSON.stringify({ appID: appId, environment: "development", recipientID, event: "support.update", data: { record: "opaque" } }),
    });
    assert.equal((await notify()).status, 200);
    assert.deepEqual(f.pushRequests.map(request => new URL(request.url).pathname), ["/3/device/aabbccdd"]);
    assert.equal((await send(mf, "device", { installationID, deviceToken: "11223344" }, headers, "PUT")).status, 404);
    assert.equal((await send(mf, "events", { event: "support.update", data: {} }, {
      ...capabilityHeaders, "idempotency-key": crypto.randomUUID(), "event-created-at": new Date().toISOString(),
    })).status, 404);
    assert.equal((await mf.dispatchFetch("https://apnw.test/send", { method: "POST" })).status, 404);
    assert.equal((await register("11223344", { mutateToken: true })).status, 404);
    assert.equal(f.pushRequests.length, 1);
    const rotated = await register("11223344");
    assert.equal(rotated.status, 200, await rotated.clone().text());
    assert.equal((await rotated.json()).recipientID, recipientID);
    assert.equal((await notify()).status, 200);
    assert.equal(new URL(f.pushRequests[1].url).pathname, "/3/device/11223344");
    assert.equal((await send(mf, "device", { installationID }, headers, "DELETE")).status, 200);
    assert.equal((await notify()).status, 404);
    assert.equal(f.pushRequests.length, 2);
  });
});

test("APNW preserves verified build denials and consumes the local enrollment challenge", async () => {
  const binding = async (request) => {
    if (new URL(request.url).pathname === "/v1/challenge") {
      return Response.json({ ok: true, registered: false, challenge: crypto.randomUUID(), buildPolicyId: "policy-1" });
    }
    return Response.json({ ok: false, code: "build_not_allowed", buildPolicyId: "policy-2", registered: true }, { status: 403 });
  };
  await withWorkers(async (mf, f, _db, stub) => {
    const { buildPolicyId, challengeID, submit } = await enrollment(mf, f);
    assert.equal(buildPolicyId, "policy-1");
    const response = await submit();
    assert.equal(response.status, 403);
    const { error } = await response.json();
    assert.equal(error.code, "build_not_allowed");
    assert.equal(error.buildPolicyId, "policy-2");
    assert.equal(error.registered, true);
    assert.equal(await stub.hasChallenge(challengeID), false);
    assert.equal((await submit()).status, 404);
  }, { binding });
});

test("D1 rollback preserves both enrollment challenges until a definitive rejection", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    await db.prepare("DELETE FROM app_attest_keys").run();
    await db.prepare("DELETE FROM app_attest_evidence").run();
    const { challengeID, challenge, submit } = await enrollment(mf, f);
    const pending = () => db.prepare("SELECT challenge FROM app_attest_challenges WHERE challenge = ?").bind(challenge).first();
    await db.prepare("CREATE TRIGGER offline BEFORE DELETE ON app_attest_challenges BEGIN SELECT RAISE(ABORT,'offline'); END").run();
    assert.equal((await submit()).status, 503);
    await assert.rejects(() => stub.restart(), /test restart/);
    const ns = await mf.getDurableObjectNamespace("PROVISIONING", "apnw");
    const restarted = ns.get(ns.idFromName(shardName(f.keyId)));
    // The Swift client checks registration with a fresh challenge before each retry.
    for (let i = 0; i < 10; ++i) {
      await enrollment(mf, f);
      assert.equal((await submit()).status, 503);
    }
    assert.equal(await restarted.hasChallenge(challengeID), true);
    assert.deepEqual(await pending(), { challenge });
    await db.prepare("DROP TRIGGER offline").run();
    // Our test CA is deliberately distinct from Apple's. The real shared Worker
    // rejects this proof once D1 can commit the challenge consumption.
    assert.equal((await submit()).status, 404);
    assert.equal(await pending(), null);
    assert.equal(await restarted.hasChallenge(challengeID), false);
  });
});

test("APNW protects in-flight and retryable enrollments across repeated status checks", { timeout: 10_000 }, async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const attempts = [];
  let shared;
  // Use the owned fixture for a successful enrollment. Keep key lookup and
  // APNW's verification of the evidence and fraud receipt on their real paths.
  const binding = async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/challenge") return Response.json({ ok: true, registered: false, challenge: "owned enrollment test challenge" });
    if (path !== "/v1/attest") return shared.fetch(request);
    attempts.push(await request.json());
    if (attempts.length === 1) {
      entered.resolve();
      await release.promise;
      return Response.json({ ok: false, code: "verification_unavailable" }, { status: 503 });
    }
    return Response.json({ ok: true });
  };
  await withWorkers(async (mf, f, db, stub) => {
    shared = await mf.getWorker("app-attest");
    const { challengeID, submit } = await enrollment(mf, f);
    const [original] = await stub.challenges(keyRef(f.keyId));
    const first = submit();
    await entered.promise;
    let concurrent;
    try {
      for (let i = 0; i < 8; ++i) await enrollment(mf, f);
      concurrent = await submit();
    } finally { release.resolve(); }
    assert.equal((await first).status, 503);
    assert.equal(concurrent.status, 503);
    assert.equal(attempts.length, 1);
    for (let i = 0; i < 12; ++i) {
      const response = await send(mf, "app-attest/challenge", {
        keyID: f.keyId, purpose: i % 2 ? "attest_key" : "provision_channel",
      });
      assert.equal(response.status, 201);
    }
    const retained = await stub.challenges(keyRef(f.keyId));
    assert.equal(retained.length, 8);
    assert.deepEqual(retained.find(row => row.challenge_id === challengeID), original);
    const retry = await submit();
    assert.equal(retry.status, 201, await retry.text());
    assert.equal((await stub.policy(keyRef(f.keyId))).fraud_status, "accepted");
    assert.equal(await stub.hasChallenge(challengeID), false);
    assert.equal((await submit()).status, 404);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1], attempts[0]);
  }, { binding });
});

test("a key with eight pending proofs waits for expiry without losing any proof", async () => {
  const binding = async (request) => new URL(request.url).pathname === "/v1/challenge"
    ? Response.json({ ok: true, registered: false, challenge: crypto.randomUUID() })
    : Response.json({ ok: false, code: "verification_unavailable" }, { status: 503 });
  await withWorkers(async (mf, f, db, stub) => {
    const pending = [];
    const start = Date.now();
    for (let i = 0; i < 8; ++i) {
      await stub.setClock(start + i * 1_000);
      const item = await enrollment(mf, f);
      assert.equal((await item.submit()).status, 503);
      pending.push(item);
    }
    await stub.setClock(start + 299_999);
    assert.equal((await pending[0].submit()).status, 503);
    const blocked = await send(mf, "app-attest/challenge", { keyID: f.keyId, purpose: "attest_key" }, {});
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "1");
    for (const item of pending) assert.equal(await stub.hasChallenge(item.challengeID), true);
    await stub.setClock(start + 300_000);
    assert.equal((await pending[0].submit()).status, 404);
    const fresh = await enrollment(mf, f);
    const rows = await stub.challenges(keyRef(f.keyId));
    assert.deepEqual(rows.map(row => row.challenge_id).sort(), [...pending.slice(1), fresh].map(item => item.challengeID).sort());
  }, { binding });
});

test("a policy lookup outage after shared enrollment leaves the challenge consumed", async () => {
  const binding = async (request) => {
    switch (new URL(request.url).pathname) {
      case "/v1/challenge": return Response.json({ ok: true, registered: false, challenge: "owned enrollment test challenge" });
      case "/v1/attest": return Response.json({ ok: true });
      case "/v1/key": return Response.json({ ok: false, code: "verification_unavailable" }, { status: 503 });
      default: throw new Error("Unexpected binding operation");
    }
  };
  await withWorkers(async (mf, f, db, stub) => {
    const { challengeID, submit } = await enrollment(mf, f);
    assert.equal((await submit()).status, 503);
    assert.equal(await stub.hasChallenge(challengeID), false);
    assert.equal((await submit()).status, 404);
  }, { binding });
});

test("one gateway enrollment provisions APNW, applies its receipt policy, and uses one global counter", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    assert.equal((await mf.dispatchFetch("https://apnw.test/health")).status, 200);
    const shared = await mf.getWorker("app-attest");
    const challenge = await (await post(shared, "challenge", { keyId: f.keyId, purpose: "assertion" })).json();
    const payload = `gateway-v1\n${appId}\n${challenge.challenge}`;
    const gateway = await post(shared, "verify", { keyId: f.keyId, challenge: challenge.challenge, payload, assertion: assertion(f, 1, Buffer.from(payload)) });
    assert.equal(gateway.status, 200, await gateway.clone().text());
    const apnw = await provision(mf, f, 2);
    assert.equal(apnw.status, 201, await apnw.clone().text());
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys").first()).sign_count, 2);
    assert.equal((await stub.policy(keyRef(f.keyId))).fraud_status, "accepted");
    assert.equal((await provision(mf, f, 2)).status, 404);
    assert.equal((await provision(mf, f, 3, { mutate: true })).status, 404);
  });
});

test("APNW and the shared Worker agree on Apple assertion flags and both extension formats", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    const named = { validationCategory: 3, bundleVersion: "42" };
    const apple = { apple_validation_category_01: Uint8Array.of(3, 0, 0, 0), apple_bundle_version_01: "42" };
    const attempts = [
      { flags: 0 },
      { flags: 0x40 },
      { flags: 0x80, extensions: named },
      { flags: 0x40, extensions: apple },
      { flags: 0xc0, extensions: named },
    ];
    for (const [index, options] of attempts.entries()) {
      const response = await provision(mf, f, index + 1, options);
      assert.equal(response.status, index === 0 ? 201 : 200, await response.clone().text());
    }
    for (const options of [
      { flags: 0x80 },
      { extensions: { ...named, validationCategory: 4 } },
      { extensions: { ...named, bundleVersion: " " } },
      { extensions: { ...named, apple_bundle_version_01: "42" } },
      { extensions: { ...named, apple_validation_category_01: apple.apple_validation_category_01 } },
    ]) {
      assert.equal((await provision(mf, f, attempts.length + 1, options)).status, 404);
    }
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys").first()).sign_count, attempts.length);
    assert.equal((await stub.policy(keyRef(f.keyId))).assertion_counter, attempts.length);
  });
});

test("shared enrollment does not bypass APNW's verified fraud-risk threshold", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    assert.equal((await provision(mf, f, 1)).status, 404);
    assert.equal((await stub.policy(keyRef(f.keyId))).fraud_status, "blocked");
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys").first()).sign_count, 0);
    // Receipt expiry must not turn a known fraud denial into a key rotation.
    await stub.setClock(f.receiptExpiresAt);
    assert.equal((await provision(mf, f, 1)).status, 404);
  }, { risk: 100 });
});

test("historical enrollment evidence is verified at enrollment time and fraud receipts are refreshed now", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    assert.equal((await provision(mf, f, 1)).status, 201);
    assert.equal((await stub.policy(keyRef(f.keyId))).fraud_status, "accepted");
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys").first()).sign_count, 1);
  }, { historical: true });
});

test("expired gateway enrollment receipts request fresh enrollment before Apple exchange", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    // An old proof still verifies at enrollment time, but its receipt can no
    // longer be exchanged. Service eligibility leaves registration intact.
    for (const counter of [1, 2]) {
      const response = await provision(mf, f, counter, { expectedServiceStatus: "receipt_expired" });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error.code, "enrollment_required");
    }
    const shared = await mf.getWorker("app-attest");
    const status = await (await post(shared, "challenge", { keyId: f.keyId, purpose: "assertion", audience: "apnw" })).json();
    assert.equal(status.registered, true);
    assert.equal(await stub.policy(keyRef(f.keyId)), undefined);
    assert.equal(f.receiptRequests.length, 0);
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys").first()).sign_count, 0);
  }, { expiredReceipt: true, receiptStatus: 404 });
});

test("APNW uses the latest cached receipt and recovers after its expiry across restart", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    assert.equal((await provision(mf, f, 1)).status, 201);
    // Original ATTEST is now expired; the refreshed receipt remains valid.
    await stub.setClock(Date.now() + 24 * 86_400_000);
    assert.equal((await provision(mf, f, 2)).status, 200);
    await stub.markFraudError(keyRef(f.keyId));
    await stub.restart().catch(() => {});
    const namespace = await mf.getDurableObjectNamespace("PROVISIONING", "apnw");
    const restarted = namespace.get(namespace.idFromName(shardName(f.keyId)));
    await restarted.setClock(f.receiptExpiresAt - 1);
    const response = await provision(mf, f, 3, {
      beforeSend: () => restarted.setClock(f.receiptExpiresAt),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, "enrollment_required");
    assert.equal((await provision(mf, f, 4, { expectedServiceStatus: "receipt_expired" })).status, 409);
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys").first()).sign_count, 2);
    assert.equal(f.receiptRequests.length, 1);
  }, { historical: true });
});

test("a transient Apple receipt outage retains the shared key", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    assert.equal((await provision(mf, f, 1)).status, 201);
    assert.equal((await stub.policy(keyRef(f.keyId))).fraud_status, "pending");
    assert.equal((await provision(mf, f, 2)).status, 200);
    assert.equal(f.receiptRequests.length, 1);
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys").first()).sign_count, 2);
  }, { receiptStatus: 503 });
});

test("an unavailable binding returns 503 before APNW provisions a channel", async () => {
  await withWorkers(async (mf, f) => {
    assert.equal((await mf.dispatchFetch("https://apnw.test/health")).status, 503);
    const response = await send(mf, "app-attest/challenge", { keyID: f.keyId, purpose: "provision_channel" });
    assert.equal(response.status, 503);
  }, { binding: null });
});


test("overlapping digest membership survives transaction rollback and actual object restart", async () => {
  await withWorkers(async (mf, f) => {
    const ns = await mf.getDurableObjectNamespace("CHANNELS", "apnw");
    const id = ns.idFromName("multi-key-digest-restart");
    let stub = ns.get(id);
    const now = Date.UTC(new Date().getUTCFullYear() + 1, 11, 23, 4);
    await stub.setClock(now);
    await stub.provision("admin");
    await stub.registerDevice("installation", "12345678", "owner");
    const app = { bundleID: appleAppId, notificationFallback: { title: "Update", body: "You have a new update." } };
    const input = (eventID, keys) => ({ app, appID: appId, clientCreatedAt: now, event: "check.request", fingerprint: eventID, idempotencyKey: eventID, options: { coalesce: { keys, mode: "digest", windowSeconds: 60 } } });
    const first = crypto.randomUUID(), second = crypto.randomUUID(), failed = crypto.randomUUID();
    await stub.publish(input(first, ["record:1", "project:42"]));
    await stub.publish(input(second, ["record:2", "project:42"]));
    await stub.failNextPublish();
    await assert.rejects(() => stub.publish(input(failed, ["record:3", "project:42"])), /injected failure/);
    await stub.allowPublish();
    assert.equal((await stub.digestMemberships()).length, 4);
    assert.equal((await stub.deliverBatch(first, 0, app)).held, true);
    await assert.rejects(() => stub.restart(), /test restart/);
    stub = ns.get(id);
    await stub.setClock(now + 61000);
    assert.equal((await stub.digestMemberships()).length, 4);
    await stub.deliverBatch(first, 0, app);
    await stub.deliverBatch(second, 0, app);
    assert.equal(f.pushRequests.length, 1);
    assert.equal(f.pushRequests[0].body.apnw.summary.key, "project:42");
    assert.deepEqual(f.pushRequests[0].body.apnw.summary.events.map(ref => ref.id).sort(), [first, second].sort());
    assert.deepEqual((await stub.deliveryState()).map(row => row.status), ["accepted", "accepted"]);
    await stub.closeChannel("admin");
  });
});

test("acknowledged recipient policy survives unregistration and actual object restart", async () => {
  await withWorkers(async (mf, f) => {
    const ns = await mf.getDurableObjectNamespace("CHANNELS", "apnw");
    const id = ns.idFromName("recipient-policy-restart");
    let stub = ns.get(id);
    const now = Date.now();
    await stub.provision("admin");
    await stub.registerDevice("installation", "12345678", "owner");
    const policy = { enabled: false, categories: ["checks"], allowedInterruptionLevels: ["passive", "active"], quietHours: { start: "22:00", end: "08:00", timeZone: "America/New_York" }, quietHoursHandling: "defer", urgentExceptions: [] };
    assert.equal((await stub.updateDeliveryPolicy("installation", "owner", 0, policy)).revision, 1);
    await stub.unregisterDevice("installation", "owner");
    await assert.rejects(() => stub.restart(), /test restart/);
    stub = ns.get(id);
    await stub.registerDevice("installation", "87654321", "owner");
    const restored = await stub.deliveryPolicy("installation", "owner");
    assert.equal(restored.ok, true);
    assert.equal(restored.revision, 2);
    assert.equal(restored.policy.enabled, false);
    assert.equal(restored.policy.categories[0], "checks");
    assert.equal(restored.policy.quietHours.timeZone, "America/New_York");
    const app = { bundleID: appleAppId, notificationFallback: { title: "Update", body: "You have a new update." } };
    const eventID = crypto.randomUUID();
    await stub.publish({ app, appID: appId, clientCreatedAt: now, event: "check.request", fingerprint: eventID, idempotencyKey: eventID });
    assert.equal((await stub.deliverBatch(eventID, 0, app)).retryable, false);
    assert.equal(f.pushRequests.length, 0);
    assert.deepEqual((await stub.deliveryState()).map(row => row.status), ["permanent"]);
    await stub.closeChannel("admin");
  });
});

test("notification due times, cancellation, and replacement survive actual object restart", async () => {
  await withWorkers(async (mf, f) => {
    const ns = await mf.getDurableObjectNamespace("CHANNELS", "apnw");
    const id = ns.idFromName("delivery-restart");
    let stub = ns.get(id);
    const now = Date.parse("2026-12-23T04:00:00Z");
    await stub.setClock(now);
    await stub.provision("admin");
    await stub.registerDevice("installation", "12345678", "owner");
    const policy = { enabled: true, categories: null, allowedInterruptionLevels: ["passive", "active"], quietHours: { start: "22:00", end: "08:00", timeZone: "America/New_York" }, quietHoursHandling: "defer", urgentExceptions: [] };
    assert.equal((await stub.updateDeliveryPolicy("installation", "owner", 0, policy)).ok, true);
    const app = { bundleID: appleAppId, notificationFallback: { title: "Update", body: "You have a new update." } };
    const input = (eventID, revision) => ({ app, appID: appId, clientCreatedAt: now, event: "check.request", dataJSON: "{}", fingerprint: eventID, idempotencyKey: eventID, options: { expiresAt: "2026-12-24T04:00:00Z", replacement: { key: "request", revision } } });
    const older = crypto.randomUUID(), newer = crypto.randomUUID(), live = crypto.randomUUID();
    await stub.publish(input(older, 1));
    assert.equal((await stub.deliverBatch(older, 0, app)).held, true);
    assert.equal((await stub.deliveryState())[0].next_due_at, Date.parse("2026-12-23T13:00:00Z"));
    // Inject failure between predecessor retirement and new recipient insertion.
    // SQLite must roll back the retirement, head, and event together.
    await stub.failNextPublish();
    await assert.rejects(() => stub.publish(input(newer, 2)), /injected failure/);
    assert.equal((await stub.deliveryState())[0].status, "pending");
    await stub.allowPublish();
    await stub.publish(input(newer, 2));
    const control = { appID: appId, controlID: crypto.randomUUID(), fingerprint: "cancel-newer", cancellation: { ids: [newer] } };
    await stub.cancelNotifications(control);
    await stub.publish({ ...input(live, 0), options: { expiresAt: "2026-12-24T04:00:00Z" } });
    assert.equal((await stub.deliverBatch(live, 0, app)).held, true);
    await assert.rejects(() => stub.restart(), /test restart/);
    stub = ns.get(id);
    await stub.setClock(now + 10 * 3600000);
    assert.equal((await stub.cancelNotifications(control)).ok, true);
    await stub.publish(input(older, 1));
    await stub.publish(input(newer, 2));
    await stub.deliverBatch(older, 0, app);
    await stub.deliverBatch(newer, 0, app);
    assert.equal(f.pushRequests.length, 0);
    await stub.deliverBatch(live, 0, app);
    assert.equal(f.pushRequests.length, 1);
    assert.equal(f.pushRequests[0].body.apnw.notificationID, live);
    assert.deepEqual((await stub.deliveryState()).map(r => r.status).sort(), ["accepted", "permanent", "permanent"]);
  });
});
