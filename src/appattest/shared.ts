import type { Env } from "../types";
import { AppAttestVerificationError } from "./verifier";

export class SharedAppAttestUnavailable extends Error {}
export class SharedBuildNotAllowed extends AppAttestVerificationError {
  constructor(readonly buildPolicyId?: string, readonly registered = false) { super(); }
}

export interface SharedKey {
  ok: true;
  appId: string;
  audience: "apnw";
  appleAppId: string;
  environment: "development" | "production";
  publicKey: string;
  signCount: number;
  evidence: { attestation: string; client_data_hash: string; attested_at: number } | null;
}

export async function callShared(
  env: Env, appId: string, operation: "challenge" | "attest" | "verify" | "key" | "health",
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let response: Response;
  let result: Record<string, unknown>;
  try {
    if (!env.APP_ATTEST) throw new Error("Missing binding");
    response = await env.APP_ATTEST.fetch(`https://app-attest/v1/${operation}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, appId, audience: "apnw" }),
    });
    result = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result) || response.status >= 500 ||
      (response.ok ? result.ok !== true : result.ok !== false || typeof result.code !== "string")) {
      throw new Error("Invalid service response");
    }
  } catch { throw new SharedAppAttestUnavailable(); }
  if (!response.ok) {
    if (response.status === 403 && result.code === "build_not_allowed") {
      throw new SharedBuildNotAllowed(typeof result.buildPolicyId === "string" ? result.buildPolicyId : undefined, result.registered === true);
    }
    if (operation === "key" && result.code === "unknown_key") return result;
    throw new AppAttestVerificationError();
  }
  return result;
}

export function canonicalKeyID(keyID: string): string {
  return btoa(atob(keyID.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(keyID.length / 4) * 4, "=")));
}

export function spkiFromPem(pem: string): string {
  return pem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, "");
}
