// The phone link's self-signed certificate (src/util/x509.ts): one Node, Bun's
// TLS and a phone's pin all read the same way.

import { describe, expect, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey, X509Certificate } from "crypto";
import { connect } from "tls";
import { certFingerprint, pemToDer, selfSigned } from "../src/util/x509";

describe("selfSigned", () => {
    const made = selfSigned("cavvy-phone-link", { now: new Date("2026-11-24T10:00:00Z") });
    const x = new X509Certificate(made.der);

    test("parses, names itself, and is signed by its own key", () => {
        expect(x.subject).toBe("CN=cavvy-phone-link");
        expect(x.issuer).toBe("CN=cavvy-phone-link");
        expect(x.subjectAltName).toBe("DNS:cavvy-phone-link");
        expect(x.ca).toBe(false);
        expect(x.verify(x.publicKey)).toBe(true);
        expect(x.publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    });

    test("valid from a day before for twenty years", () => {
        expect(new Date(x.validFrom).toISOString()).toBe("2026-11-23T10:00:00.000Z");
        expect(new Date(x.validTo).toISOString()).toBe("2046-11-24T10:00:00.000Z");
    });

    test("dates from 2050 on are GeneralizedTime", () => {
        const late = new X509Certificate(selfSigned("x", { now: new Date("2040-01-02T03:04:05Z") }).der);
        expect(new Date(late.validTo).toISOString()).toBe("2060-01-02T03:04:05.000Z");
    });

    test("its key is the certificate's", () => {
        const pub = createPublicKey(createPrivateKey(made.keyPem)).export({ type: "spki", format: "der" });
        expect(Buffer.compare(pub, x.publicKey.export({ type: "spki", format: "der" }))).toBe(0);
    });

    test("the fingerprint is SHA-256 of the DER, base64url, and the PEM says the same", () => {
        expect(certFingerprint(made.der)).toBe(Buffer.from(x.fingerprint256.replace(/:/g, ""), "hex").toString("base64url"));
        expect(certFingerprint(pemToDer(made.certPem))).toBe(certFingerprint(made.der));
        expect(certFingerprint(made.der)).not.toContain("=");
    });

    test("a TLS server takes it, and serves the very certificate pinned", async () => {
        const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert: made.certPem, key: made.keyPem }, fetch: () => new Response("ok") });
        try {
            const raw = await new Promise<Buffer>((resolve, reject) => {
                const s = connect({ host: "127.0.0.1", port: srv.port!, rejectUnauthorized: false }, () => {
                    resolve(s.getPeerCertificate().raw);
                    s.end();
                });
                s.on("error", reject);
            });
            expect(createHash("sha256").update(raw).digest("base64url")).toBe(certFingerprint(made.der));
        } finally {
            srv.stop(true);
        }
    });
});
