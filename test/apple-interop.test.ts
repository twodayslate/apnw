import { describe, expect, it } from "vitest";
import { apps } from "../src/apps";
import { verifyAppAttestReceipt } from "../src/appattest/receipt";
import { spkiFromPem } from "../src/appattest/shared";
import {
  validateAssertionPolicy,
  verifyAssertion,
  verifyAttestation,
} from "../src/appattest/verifier";
import assertion from "./fixtures/apple-assertion.json";
import development from "./fixtures/apple-attestation-development.json";
import production from "./fixtures/apple-attestation-production.json";

// https://www.apple.com/certificateauthority/Apple_App_Attestation_Root_CA.pem
const rootCertificatePem = `
-----BEGIN CERTIFICATE-----
MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD
-----END CERTIFICATE-----
`.trim();

const teamID = "V8H6LQ9448";
const app = { ...apps.chain_of_custody, bundleID: "io.uebelacker.AppAttestExample" };
const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const digest = async (bytes: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

describe("Apple App Attest interoperability", () => {
  for (const [environment, fixture, date] of [
    ["production", production, "2024-02-07T21:09:00Z"],
    ["development", development, "2024-02-04T20:28:00Z"],
  ] as const) {
    it(`checks the original ${environment} credential and Apple-signed receipt`, async () => {
      const verificationTime = Date.parse(date);
      const clientDataHash = await digest(decode(fixture.challenge));
      const verified = await verifyAttestation({
        app, teamID, appAttestEnvironment: environment, verificationTime,
        rootCertificatePem, keyID: fixture.keyId,
        attestation: decode(fixture.attestation), clientDataHash,
      });
      const input = {
        type: "ATTEST" as const, verificationTime, clientDataHash,
        expectedAppID: `${teamID}.${app.bundleID}`, environment,
        expectedPublicKeySpki: verified.publicKeySpki, receipt: verified.receipt,
      };
      await expect(verifyAppAttestReceipt(input)).resolves.toMatchObject({
        receiptType: "ATTEST", appID: input.expectedAppID,
      });
      const wrongEnvironment: typeof environment =
        environment === "production" ? "development" : "production";
      for (const change of [
        { expectedAppID: "OTHER.example.app" },
        { environment: wrongEnvironment } as const,
        { expectedPublicKeySpki: btoa("different public key") },
        { clientDataHash: new Uint8Array(32) },
        { verificationTime: verificationTime + 300_000 },
        { type: "RECEIPT" as const },
      ]) {
        await expect(verifyAppAttestReceipt({ ...input, ...change })).rejects.toThrow();
      }
    });
  }

  it("separates historical identity evidence from current assertion policy", async () => {
    const strict = { ...app, appAttest: { ...app.appAttest, extensionPolicy: "required" as const } };
    const input = {
      app: strict, teamID, appAttestEnvironment: "production" as const,
      verificationTime: Date.parse("2024-02-07T21:09:00Z"), rootCertificatePem,
      keyID: production.keyId, attestation: decode(production.attestation),
      clientDataHash: await digest(decode(production.challenge)),
    };
    await expect(verifyAttestation(input)).rejects.toThrow();
    await expect(verifyAttestation({ ...input, enforceBuildPolicy: false })).resolves.toHaveProperty("publicKeySpki");
    await expect(validateAssertionPolicy({
      app: strict, teamID, appAttestEnvironment: "production",
      previousCounter: 0, assertion: decode(assertion.assertion),
    })).rejects.toThrow();
  });

  it("checks Apple's signed 37-byte assertion with the AT flag set", async () => {
    const input = {
      app, teamID, appAttestEnvironment: "production" as const,
      previousCounter: 0, assertion: decode(assertion.assertion),
      clientDataHash: await digest(new TextEncoder().encode(assertion.payload)),
      publicKeySpki: spkiFromPem(assertion.publicKey),
    };
    await expect(validateAssertionPolicy(input)).resolves.toEqual({ counter: 1 });
    await expect(verifyAssertion(input)).resolves.toEqual({ counter: 1 });
    await expect(verifyAssertion({ ...input, clientDataHash: new Uint8Array(32) })).rejects.toThrow();
  });
});
