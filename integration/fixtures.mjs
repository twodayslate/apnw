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
import { encode } from "cbor-x";

cryptoProvider.set(crypto);
setEngine("webcrypto", crypto, crypto.subtle);
export const appId = "chain_of_custody";
export const appleAppId = "TESTTEAM12.com.twodayslate.coc";
const hash = async (data) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const pair = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const algorithm = { name: "ECDSA", hash: "SHA-256" };
const base64 = (data) => Buffer.from(data).toString("base64");

export async function fixture(risk = 0, { historical = false } = {}) {
  const rootKeys = await pair(), intermediateKeys = await pair(), keys = await pair();
  const now = Date.now(), attestedAt = now - (historical ? 7 * 86_400_000 : 0);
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
    encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, raw.slice(1, 33)], [-3, raw.slice(33, 65)]])),
  ]);
  const nonce = await hash(Buffer.concat([authData, clientDataHash]));
  const leaf = await X509CertificateGenerator.create({
    subject: "CN=APNW Owned Test Key", issuer: intermediate.subject, serialNumber: "03", ...validity,
    signingAlgorithm: algorithm, publicKey: keys.publicKey, signingKey: intermediateKeys.privateKey,
    extensions: [new BasicConstraintsExtension(false, undefined, true), new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
      new Extension("1.2.840.113635.100.8.2", false, new Uint8Array([...Buffer.from([0x30, 0x24, 0xa1, 0x22, 0x04, 0x20]), ...nonce]).buffer)],
  }, crypto);
  const spki = base64(await crypto.subtle.exportKey("spki", keys.publicKey));
  const refreshedLeaf = await X509CertificateGenerator.create({
    subject: "CN=APNW Owned Test Receipt", issuer: intermediate.subject, serialNumber: "04",
    notBefore: new Date(now - 60_000), notAfter: new Date(now + 86_400_000),
    signingAlgorithm: algorithm, publicKey: keys.publicKey, signingKey: intermediateKeys.privateKey,
    extensions: [new BasicConstraintsExtension(false, undefined, true), new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true)],
  }, crypto);
  const intermediateCertificate = new Certificate({ schema: asn1.fromBER(intermediate.rawData).result });
  async function receipt(type) {
    const signingCertificate = new Certificate({ schema: asn1.fromBER(type === "ATTEST" ? leaf.rawData : refreshedLeaf.rawData).result });
    const fields = [[2, appleAppId], [3, spki], [6, type], [12, new Date(type === "ATTEST" ? attestedAt : now).toISOString()]];
    if (type === "RECEIPT") fields.push([17, String(risk)], [19, new Date(Date.now() + 60_000).toISOString()]);
    const payload = new asn1.Set({ value: fields.map(([id, text]) => new asn1.Sequence({ value: [
      new asn1.Integer({ value: id }), new asn1.Integer({ value: 1 }),
      new asn1.OctetString({ valueHex: new asn1.Utf8String({ value: text }).toBER(false) }),
    ] })) }).toBER(false);
    const data = new SignedData({
      version: 1,
      encapContentInfo: new EncapsulatedContentInfo({ eContentType: "1.2.840.113549.1.7.1", eContent: new asn1.OctetString({ valueHex: payload }) }),
      certificates: [signingCertificate, intermediateCertificate],
      signerInfos: [new SignerInfo({ version: 1, sid: new IssuerAndSerialNumber({ issuer: signingCertificate.issuer, serialNumber: signingCertificate.serialNumber }) })],
    });
    await data.sign(keys.privateKey, 0, "SHA-256");
    return new Uint8Array(new ContentInfo({ contentType: "1.2.840.113549.1.7.2", content: data.toSchema(true) }).toSchema().toBER(false));
  }
  const attestation = encode(new Map([
    ["fmt", "apple-appattest"], ["authData", authData],
    ["attStmt", new Map([["x5c", [new Uint8Array(leaf.rawData), new Uint8Array(intermediate.rawData)]], ["receipt", await receipt("ATTEST")]])],
  ]));
  return { keys, keyId, spki, clientDataHash: base64(clientDataHash), attestation: base64(attestation),
    root: root.toString("pem"), receipt: base64(await receipt("RECEIPT")), attestedAt };
}
