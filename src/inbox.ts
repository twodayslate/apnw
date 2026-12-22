import { capabilityValueDigest, toHex } from "./auth";

// Uses the existing App Attest challenge/signature protocol. Bind every mutable
// registration value so a proof cannot register a different token or inbox owner.
export async function inboxBindingDigest(input: {
  appID: string;
  environment: string;
  channelCapability: string;
  administratorCapability: string;
  installationCapability: string;
  installationID: string;
  deviceToken: string;
}): Promise<string> {
  const values = await Promise.all([
    capabilityValueDigest(input.channelCapability),
    capabilityValueDigest(input.administratorCapability),
    capabilityValueDigest(input.installationCapability),
  ]);
  return toHex(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          [
            "apnw-inbox-binding-v1",
            "PUT",
            "provision_inbox",
            input.environment,
            input.appID,
            ...values,
            input.installationID,
            input.deviceToken,
          ].join("\n"),
        ),
      ),
    ),
  );
}
