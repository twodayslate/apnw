import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, createPublicKey, sign, generateKeyPairSync } from "node:crypto";
import { readFile, readdir, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { Encoder } from "cbor-x";
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from "miniflare";
import { fixture, appId, appleAppId } from "./fixtures.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.resolve("@twodayslate/app-attest/worker"))));
await mkdir(".wrangler/integration", { recursive: true });
await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import handler, { ProvisioningObject } from "./src/index.ts";
    export { ChannelObject } from "./src/index.ts";
    export default handler;
    export class TestProvisioningObject extends ProvisioningObject {
      policy(key) { return this.ctx.storage.sql.exec("SELECT fraud_status,assertion_counter FROM app_attest_keys WHERE key_id = ?",key).toArray()[0]; }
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
function assertion(f, counter, payload) {
  const authData = Buffer.concat([sha256(appleAppId), Buffer.alloc(5)]);
  authData.writeUInt32BE(counter, 33);
  const nonce = sha256(Buffer.concat([authData, sha256(payload)]));
  return Buffer.from(encoder.encode({ signature: new Uint8Array(sign("sha256", nonce, f.keys.privateKey)), authenticatorData: new Uint8Array(authData) })).toString("base64");
}
const post = (worker, op, body) => worker.fetch(`https://app-attest/v1/${op}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ appId, audience: "gateway", ...body }),
});
async function withWorkers(run, { risk = 0, bind = true, historical = false } = {}) {
  const f = await fixture(risk, { historical });
  const provider = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" });
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: "apnw", scriptPath: ".wrangler/integration/apnw.js", modules: true, compatibilityDate: "2026-07-26",
    durableObjects: { CHANNELS: { className: "ChannelObject", useSQLite: true }, PROVISIONING: { className: "TestProvisioningObject", useSQLite: true } },
    queueProducers: { DELIVERY_QUEUE: "delivery-test" }, serviceBindings: bind ? { APP_ATTEST: "app-attest" } : {},
    bindings: { APNS_ENVIRONMENT: "development", APNS_KEY_ENVIRONMENT: "development", APP_ATTEST_ENVIRONMENT: "development", SERVICE_VERSION: "integration",
      APNS_KEY_ID: "TESTKEY123", APNS_TEAM_ID: "TESTTEAM12", APNS_KEY_P8: Buffer.from(provider).toString("base64"),
      DEVICECHECK_KEY_ID: "TESTDC1234", DEVICECHECK_KEY_P8: Buffer.from(provider).toString("base64"), APP_ATTEST_ROOT_CERT_PEM: f.root,
      LOG_CORRELATION_KEY: Buffer.alloc(32, 3).toString("base64url"), LOG_SAMPLE_RATE: "0" },
    outboundService: async () => new Response(f.receipt),
  }, {
    name: "app-attest", scriptPath: ".wrangler/integration/attest.js", modules: true,
    compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "attest-integration" },
    bindings: { APP_ATTEST_APPS: JSON.stringify({ [appId]: { appleAppIds: [appleAppId], audiences: ["gateway", "apnw"],
      allowDevelopmentEnvironment: true } }) },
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
async function provision(mf, f, counter, mutate = false) {
  const response = await send(mf, "app-attest/challenge", { keyID: f.keyId, purpose: "provision_channel" });
  assert.equal(response.status, 201, await response.clone().text());
  const challenge = await response.json();
  assert.equal(challenge.registered, true);
  const binding = sha256(["apnw-provision-binding-v1", "PUT", "provision_channel", "development", appId,
    sha256(Buffer.from(cap, "base64url")).toString("hex"), sha256(Buffer.from(admin, "base64url")).toString("hex")].join("\n"));
  return send(mf, "channel", { keyID: f.keyId, challengeID: challenge.challengeID,
    assertion: assertion(f, counter, Buffer.concat([Buffer.from(challenge.challenge, "base64url"), binding])) },
    mutate ? { ...capabilityHeaders, "X-Channel-Admin-Authorization": `Bearer ${Buffer.alloc(32, 4).toString("base64url")}` } : capabilityHeaders, "PUT");
}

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
    assert.equal((await provision(mf, f, 3, true)).status, 404);
  });
});

test("shared enrollment does not bypass APNW's verified fraud-risk threshold", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    assert.equal((await provision(mf, f, 1)).status, 404);
    assert.equal((await stub.policy(keyRef(f.keyId))).fraud_status, "blocked");
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys").first()).sign_count, 0);
  }, { risk: 100 });
});

test("historical enrollment evidence is verified at enrollment time and fraud receipts are refreshed now", async () => {
  await withWorkers(async (mf, f, db, stub) => {
    assert.equal((await provision(mf, f, 1)).status, 201);
    assert.equal((await stub.policy(keyRef(f.keyId))).fraud_status, "accepted");
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys").first()).sign_count, 1);
  }, { historical: true });
});

test("an unavailable binding returns 503 before APNW provisions a channel", async () => {
  await withWorkers(async (mf, f) => {
    assert.equal((await mf.dispatchFetch("https://apnw.test/health")).status, 503);
    const response = await send(mf, "app-attest/challenge", { keyID: f.keyId, purpose: "provision_channel" });
    assert.equal(response.status, 503);
  }, { bind: false });
});
