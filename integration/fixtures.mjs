// Owned keys and certificates for functional integration tests; never used by deployments.
import "reflect-metadata";
import {
  BasicConstraintsExtension, Extension, KeyUsageFlags, KeyUsagesExtension,
  X509CertificateGenerator, cryptoProvider,
} from "@peculiar/x509";
import * as asn1 from "asn1js";
import {
  Certificate, ContentInfo, SignedData, SignerInfo, IssuerAndSerialNumber, EncapsulatedContentInfo, setEngine,
} from "pkijs";
import { Encoder } from "cbor-x";

const encoder = new Encoder({ useRecords: false, mapsAsObjects: false, tagUint8Array: false });

cryptoProvider.set(crypto);
setEngine("webcrypto", crypto, crypto.subtle);
export const appId = "chain_of_custody";
export const appleAppId = "TESTTEAM12.com.twodayslate.coc";
const hash = async (data) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const pair = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const algorithm = { name: "ECDSA", hash: "SHA-256" };
const base64 = (data) => Buffer.from(data).toString("base64");

// Sign receipts independently of both the credential CA and the device key.
const receiptCAKeys = await pair();
const receiptCA = await X509CertificateGenerator.createSelfSigned({
  name: "CN=APNW Test Receipt Root", serialNumber: "10", keys: receiptCAKeys, signingAlgorithm: algorithm,
  notBefore: new Date(Date.now() - 40 * 86_400_000), notAfter: new Date(Date.now() + 86_400_000),
  extensions: [new BasicConstraintsExtension(true, 0, true), new KeyUsagesExtension(KeyUsageFlags.keyCertSign, true)],
}, crypto);
export const receiptRootBase64 = base64(receiptCA.rawData);

export async function fixture(risk = 0, { historical = false, expiredReceipt = false } = {}) {
  const rootKeys = await pair(), intermediateKeys = await pair(), keys = await pair();
  const now = Date.now(), attestedAt = now - (expiredReceipt ? 31 : historical ? 7 : 0) * 86_400_000;
  const validity = { notBefore: new Date(attestedAt - 60_000), notAfter: new Date(attestedAt + 86_400_000) };
  const caValidity = { notBefore: new Date(attestedAt - 86_400_000), notAfter: new Date(now + 365 * 86_400_000) };
  const root = await X509CertificateGenerator.createSelfSigned({
    name: "CN=APNW Owned Test Root", serialNumber: "01", ...caValidity, signingAlgorithm: algorithm, keys: rootKeys,
    extensions: [new BasicConstraintsExtension(true, 1, true), new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true)],
  }, crypto);
  const intermediate = await X509CertificateGenerator.create({
    subject: "CN=APNW Owned Test Intermediate", issuer: root.subject, serialNumber: "02", ...caValidity,
    signingAlgorithm: algorithm, publicKey: intermediateKeys.publicKey, signingKey: rootKeys.privateKey,
    extensions: [new BasicConstraintsExtension(true, 0, true), new KeyUsagesExtension(KeyUsageFlags.keyCertSign, true)],
  }, crypto);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const keyDigest = await hash(raw);
  const keyId = base64(keyDigest);
  const clientDataHash = await hash(new TextEncoder().encode("owned enrollment test challenge"));
  const authData = Buffer.concat([
    await hash(new TextEncoder().encode(appleAppId)), Buffer.from([0x40]), Buffer.alloc(4),
    Buffer.from("appattestdevelop"), Buffer.from([0, 32]), keyDigest,
    encoder.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, raw.slice(1, 33)], [-3, raw.slice(33, 65)]])),
  ]);
  const nonce = await hash(Buffer.concat([authData, clientDataHash]));
  const leaf = await X509CertificateGenerator.create({
    subject: "CN=APNW Owned Test Key", issuer: intermediate.subject, serialNumber: "03", ...validity,
    signingAlgorithm: algorithm, publicKey: keys.publicKey, signingKey: intermediateKeys.privateKey,
    extensions: [new BasicConstraintsExtension(false, undefined, true), new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
      new Extension("1.2.840.113635.100.8.2", false, new Uint8Array([...Buffer.from([0x30, 0x24, 0xa1, 0x22, 0x04, 0x20]), ...nonce]).buffer)],
  }, crypto);
  const spki = base64(await crypto.subtle.exportKey("spki", keys.publicKey));
  async function receipt(type) {
    const issued = type === "ATTEST" ? attestedAt : now;
    const signer = await pair();
    const cert = await X509CertificateGenerator.create({
      subject: "CN=APNW Test Receipt Signer", issuer: receiptCA.subject, serialNumber: type === "ATTEST" ? "11" : "12",
      notBefore: new Date(issued - 60_000), notAfter: new Date(issued + 86_400_000),
      signingAlgorithm: algorithm, publicKey: signer.publicKey, signingKey: receiptCAKeys.privateKey,
      extensions: [new BasicConstraintsExtension(false, undefined, true), new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true)],
    }, crypto);
    const signingCertificate = Certificate.fromBER(cert.rawData);
    const fields = [
      [2, appleAppId], [3, leaf.rawData], [4, clientDataHash], [6, type], [7, "sandbox"],
      [12, new Date(issued).toISOString()], [21, new Date(issued + 30 * 86_400_000).toISOString()],
    ];
    if (type === "RECEIPT") fields.push([17, String(risk)], [19, new Date(now + 60_000).toISOString()]);
    const payload = new asn1.Set({ value: fields.map(([id, value]) => new asn1.Sequence({ value: [
      new asn1.Integer({ value: id }), new asn1.Integer({ value: 1 }),
      new asn1.OctetString({ valueHex: typeof value === "string" ? new TextEncoder().encode(value) : value }),
    ] })) }).toBER(false);
    const data = new SignedData({
      version: 1,
      encapContentInfo: new EncapsulatedContentInfo({ eContentType: "1.2.840.113549.1.7.1", eContent: new asn1.OctetString({ valueHex: payload }) }),
      certificates: [signingCertificate],
      signerInfos: [new SignerInfo({ version: 1, sid: new IssuerAndSerialNumber({ issuer: signingCertificate.issuer, serialNumber: signingCertificate.serialNumber }) })],
    });
    await data.sign(signer.privateKey, 0, "SHA-256");
    return new Uint8Array(new ContentInfo({ contentType: "1.2.840.113549.1.7.2", content: data.toSchema(true) }).toSchema().toBER(false));
  }
  const initialReceipt = await receipt("ATTEST");
  const attestation = encoder.encode(new Map([
    ["fmt", "apple-appattest"], ["authData", authData],
    ["attStmt", new Map([["x5c", [new Uint8Array(leaf.rawData), new Uint8Array(intermediate.rawData)]], ["receipt", initialReceipt]])],
  ]));
  return { keys, keyId, spki, clientDataHash: base64(clientDataHash), attestation: base64(attestation),
    root: root.toString("pem"), initialReceipt: base64(initialReceipt), receipt: base64(await receipt("RECEIPT")),
    attestedAt, receiptExpiresAt: now + 30 * 86_400_000 };
}
