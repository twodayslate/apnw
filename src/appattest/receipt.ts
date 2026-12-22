import "reflect-metadata";
import * as asn1js from "asn1js";
import {
  Certificate,
  ContentInfo,
  SignedData,
  id_ContentType_Data,
  id_ContentType_SignedData,
  setEngine,
} from "pkijs";
import type { AppAttestEnvironment } from "../types";
import { receiptRootBase64 } from "./receipt-root";

setEngine("webcrypto", crypto, crypto.subtle);

const receiptRoot = Certificate.fromBER(asArrayBuffer(base64ToBytes(receiptRootBase64)));
const text = new TextDecoder("utf-8", { fatal: true });

export interface AppAttestReceiptClaims {
  appID: string;
  attestedPublicKey: Uint8Array;
  clientDataHash?: Uint8Array;
  environment?: string;
  creationTime: number;
  expirationTime?: number;
  notBefore?: number;
  receiptType: "ATTEST" | "RECEIPT";
  riskMetric?: number;
}

type ReceiptInput = {
  expectedAppID: string;
  expectedPublicKeySpki: string;
  environment: AppAttestEnvironment;
  receipt: Uint8Array;
} & (
  // Only the trusted shared enrollment can supply a historical verification time.
  | { type: "ATTEST"; verificationTime: number; clientDataHash: Uint8Array }
  | { type: "RECEIPT" }
);

export async function verifyAppAttestReceipt(input: ReceiptInput): Promise<AppAttestReceiptClaims> {
  const now = input.type === "ATTEST" ? input.verificationTime : Date.now();
  if (!Number.isFinite(now)) throw new Error("Invalid receipt verification time");
  const { signedData, payload } = readReceipt(input.receipt);
  const verified = await signedData.verify({
    signer: 0,
    checkDate: new Date(now),
    trustedCerts: [receiptRoot],
    checkChain: true,
    passedWhenNotRevValues: true,
  });
  if (!verified) throw new Error("Invalid App Attest receipt");
  const claims = parseAppAttestReceiptPayload(payload);
  const expectedEnvironment = input.environment === "development" ? "sandbox" : "production";
  if (
    claims.receiptType !== input.type ||
    claims.appID !== input.expectedAppID ||
    (claims.environment !== undefined && claims.environment !== expectedEnvironment) ||
    !constantTimeBytes(
      claims.attestedPublicKey,
      base64ToBytes(input.expectedPublicKeySpki),
    ) ||
    (input.type === "ATTEST" && (!claims.clientDataHash ||
      !constantTimeBytes(claims.clientDataHash, input.clientDataHash))) ||
    (input.type === "RECEIPT" && claims.riskMetric === undefined) ||
    claims.creationTime > now + 60_000 ||
    claims.creationTime < now - 5 * 60_000 ||
    (claims.expirationTime !== undefined && claims.expirationTime <= now)
  ) {
    throw new Error("Invalid App Attest receipt");
  }
  return claims;
}

// Only inspect receipts already verified before insertion into APNW's policy cache.
// This determines when enrollment must be replaced; it never grants access.
export function cachedReceiptExpired(receipt: Uint8Array): boolean {
  const { payload } = readReceipt(receipt);
  const { expirationTime } = parseAppAttestReceiptPayload(payload);
  return expirationTime !== undefined && expirationTime <= Date.now();
}

function readReceipt(receipt: Uint8Array): { signedData: SignedData; payload: Uint8Array } {
  const receiptAsn = asn1js.fromBER(asArrayBuffer(receipt));
  if (receiptAsn.offset !== receipt.byteLength) throw new Error("Invalid App Attest receipt");
  const contentInfo = new ContentInfo({ schema: receiptAsn.result });
  if (contentInfo.contentType !== id_ContentType_SignedData) throw new Error("Invalid App Attest receipt");
  const signedData = new SignedData({ schema: contentInfo.content });
  const { eContent, eContentType } = signedData.encapContentInfo;
  if (eContentType !== id_ContentType_Data || !(eContent instanceof asn1js.OctetString) ||
      signedData.signerInfos.length !== 1) throw new Error("Invalid App Attest receipt");
  return { signedData, payload: new Uint8Array(eContent.getValue()) };
}

export function parseAppAttestReceiptPayload(
  payload: Uint8Array,
): AppAttestReceiptClaims {
  const parsed = asn1js.fromBER(asArrayBuffer(payload));
  if (parsed.offset !== payload.byteLength || !(parsed.result instanceof asn1js.Set)) {
    throw new Error("Invalid App Attest receipt payload");
  }
  const fields = new Map<number, Uint8Array>();
  for (const item of parsed.result.valueBlock.value) {
    if (!(item instanceof asn1js.Sequence) || item.valueBlock.value.length !== 3) {
      throw new Error("Invalid App Attest receipt payload");
    }
    const [type, version, value] = item.valueBlock.value;
    if (
      !(type instanceof asn1js.Integer) ||
      !(version instanceof asn1js.Integer) ||
      !(value instanceof asn1js.OctetString)
    ) {
      throw new Error("Invalid App Attest receipt payload");
    }
    const fieldType = type.valueBlock.valueDec;
    if (fields.has(fieldType)) throw new Error("Duplicate receipt field");
    fields.set(fieldType, new Uint8Array(value.getValue()));
  }

  // Apple's OCTET STRINGs contain raw UTF-8 or binary data. Field 3 is
  // the attested certificate, whose public key must match the stored SPKI.
  const appID = text.decode(requireField(fields, 2));
  const attestedPublicKey = receiptPublicKey(requireField(fields, 3));
  const clientDataHash = fields.get(4);
  const receiptType = text.decode(requireField(fields, 6));
  const environment = fields.get(7);
  const creationTime = parseReceiptDate(requireField(fields, 12));
  if (receiptType !== "ATTEST" && receiptType !== "RECEIPT") {
    throw new Error("Invalid App Attest receipt payload");
  }
  const riskValue = fields.get(17);
  let riskMetric: number | undefined;
  if (riskValue) {
    const decimal = text.decode(riskValue);
    if (!/^[0-9]+$/.test(decimal) || !Number.isSafeInteger(Number(decimal))) {
      throw new Error("Invalid App Attest receipt metric");
    }
    riskMetric = Number(decimal);
  }
  const notBeforeValue = fields.get(19);
  const expirationValue = fields.get(21);
  return {
    appID,
    attestedPublicKey,
    ...(clientDataHash && { clientDataHash }),
    ...(environment && { environment: text.decode(environment) }),
    creationTime,
    receiptType,
    ...(riskMetric !== undefined ? { riskMetric } : {}),
    ...(notBeforeValue
      ? { notBefore: parseReceiptDate(notBeforeValue) }
      : {}),
    ...(expirationValue
      ? { expirationTime: parseReceiptDate(expirationValue) }
      : {}),
  };
}

function receiptPublicKey(der: Uint8Array): Uint8Array {
  const { result, offset } = asn1js.fromBER(asArrayBuffer(der));
  if (offset !== der.length) throw new Error("Invalid App Attest receipt field");
  const certificate = new Certificate({ schema: result });
  return new Uint8Array(certificate.subjectPublicKeyInfo.toSchema().toBER(false));
}

function parseReceiptDate(bytes: Uint8Array): number {
  const timestamp = Date.parse(text.decode(bytes));
  if (!Number.isFinite(timestamp)) throw new Error("Invalid App Attest receipt date");
  return timestamp;
}

function requireField(
  fields: ReadonlyMap<number, Uint8Array>,
  type: number,
): Uint8Array {
  const value = fields.get(type);
  if (!value) throw new Error("Missing App Attest receipt field");
  return value;
}

function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) =>
    character.charCodeAt(0),
  );
}

function constantTimeBytes(left: Uint8Array, right: Uint8Array): boolean {
  let mismatch = left.byteLength ^ right.byteLength;
  const length = Math.max(left.byteLength, right.byteLength);
  for (let index = 0; index < length; index += 1) {
    mismatch |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return mismatch === 0;
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}
