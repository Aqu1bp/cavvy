// A self-signed certificate made here, without openssl: the phone link's TLS
// (src/server/phone-listener.ts). The phone pins the certificate itself (its
// SHA-256, shown in the pairing code), so nothing about it is checked against
// a name or an authority: it only has to be one a TLS stack takes.
//
// ECDSA P-256 with SHA-256, X.509 v3, a random serial, valid from a day ago for
// twenty years. DER is built by hand: a sequence of tag, length, contents.

import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "crypto";

const der = (tag: number, ...parts: Buffer[]): Buffer => {
    const body = Buffer.concat(parts);
    const n = body.length;
    const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : n < 0x10000 ? Buffer.from([0x82, n >> 8, n & 0xff]) : Buffer.from([0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]);
    return Buffer.concat([Buffer.from([tag]), len, body]);
};

const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const set = (...parts: Buffer[]) => der(0x31, ...parts);
const explicit = (n: number, ...parts: Buffer[]) => der(0xa0 + n, ...parts);
const utf8 = (s: string) => der(0x0c, Buffer.from(s, "utf-8"));
const bool = (v: boolean) => der(0x01, Buffer.from([v ? 0xff : 0]));
const octets = (b: Buffer) => der(0x04, b);
const bits = (b: Buffer) => der(0x03, Buffer.from([0]), b);

function integer(b: Buffer): Buffer {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0 && b[i + 1]! < 0x80) i++;
    const v = b.subarray(i);
    return der(0x02, v[0]! >= 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v);
}

function oid(dotted: string): Buffer {
    const [a, b, ...rest] = dotted.split(".").map(Number);
    const out = [a! * 40 + b!];
    for (const n of rest) {
        const chunk: number[] = [];
        let v = n;
        do {
            chunk.unshift(v & 0x7f);
            v = Math.floor(v / 128);
        } while (v > 0);
        for (let i = 0; i < chunk.length - 1; i++) chunk[i]! |= 0x80;
        out.push(...chunk);
    }
    return der(0x06, Buffer.from(out));
}

/** UTCTime before 2050, GeneralizedTime from then (RFC 5280 4.1.2.5). */
function time(d: Date): Buffer {
    const p = (n: number) => String(n).padStart(2, "0");
    const rest = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
    const y = d.getUTCFullYear();
    return y < 2050 ? der(0x17, Buffer.from(`${p(y % 100)}${rest}`, "ascii")) : der(0x18, Buffer.from(`${y}${rest}`, "ascii"));
}

const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));
const name = (cn: string) => seq(set(seq(oid("2.5.4.3"), utf8(cn))));

export interface SelfSigned {
    /** The certificate, DER. */
    der: Buffer;
    /** The same, PEM, for a TLS server. */
    certPem: string;
    /** Its private key, PKCS#8 PEM. */
    keyPem: string;
}

const pem = (label: string, b: Buffer) => `-----BEGIN ${label}-----\n${b.toString("base64").replace(/.{1,64}/g, "$&\n")}-----END ${label}-----\n`;

/** A new key and a certificate for it, named `commonName` (also its one DNS name). */
export function selfSigned(commonName: string, o: { now?: Date; key?: KeyObject } = {}): SelfSigned {
    const privateKey = o.key ?? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" });
    const now = o.now ?? new Date();
    const from = new Date(now.getTime() - 24 * 3600_000);
    const until = new Date(now.getTime());
    until.setUTCFullYear(until.getUTCFullYear() + 20);
    const serial = randomBytes(16);
    serial[0] = (serial[0]! & 0x7f) | 0x01;
    const extensions = explicit(
        3,
        seq(
            // Basic constraints: not a CA (critical).
            seq(oid("2.5.29.19"), bool(true), octets(seq())),
            // Key usage: digital signature (critical).
            seq(oid("2.5.29.15"), bool(true), octets(der(0x03, Buffer.from([7, 0x80])))),
            // Extended key usage: TLS server.
            seq(oid("2.5.29.37"), octets(seq(oid("1.3.6.1.5.5.7.3.1")))),
            // Subject alternative name: the one DNS name.
            seq(oid("2.5.29.17"), octets(seq(der(0x82, Buffer.from(commonName, "ascii"))))),
        ),
    );
    const tbs = seq(explicit(0, integer(Buffer.from([2]))), integer(serial), ECDSA_SHA256, name(commonName), seq(time(from), time(until)), name(commonName), spki, extensions);
    const signature = sign("sha256", tbs, privateKey);
    const cert = seq(tbs, ECDSA_SHA256, bits(signature));
    return { der: cert, certPem: pem("CERTIFICATE", cert), keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}

/** A certificate's DER from its PEM. */
export function pemToDer(certPem: string): Buffer {
    const b64 = certPem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
    return Buffer.from(b64, "base64");
}

/** What a phone pins: SHA-256 of the certificate's DER, base64url without padding. */
export function certFingerprint(certDer: Buffer): string {
    return createHash("sha256").update(certDer).digest("base64url");
}
