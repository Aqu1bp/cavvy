// What the phone app reads before it connects (mobile/src/link/codes.ts): a Mac's pairing link and a server's
// `pair=` line. Anything off is refused rather than half-read.

import { describe, expect, test } from "bun:test";
import { readCode, readPairing } from "../mobile/src/link/codes";

const PIN = "q0b6Hc4xQ2pKkU3m0n9vXy7zA1bC2dE3fG4hI5jK6lM"; // 43 base64url characters, as a SHA-256
const CODE = "abcdefghijklmnopQRSTUV12";

const link = (q: Record<string, string>) => `cavvy://pair?${Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
const good = { v: "1", n: "Studio Mac", h: "192.168.1.20,Studio-Mac.local", p: "47815", f: PIN, c: CODE };

describe("a Mac's pairing link", () => {
    test("is read whole", () => {
        expect(readCode(link(good))).toEqual({ name: "Studio Mac", hosts: ["192.168.1.20", "Studio-Mac.local"], port: 47815, pin: PIN, code: CODE });
    });

    test("a name with a + or an apostrophe comes through, and one left out is a Mac", () => {
        expect(readCode(link({ ...good, n: "Me’s Mac+Pro" }))?.name).toBe("Me’s Mac+Pro");
        expect(readCode(link({ ...good, n: "" }))?.name).toBe("Mac");
        expect(readCode(`cavvy://pair?v=1&n=My+Mac&h=10.0.0.2&p=47815&f=${PIN}&c=${CODE}`)?.name).toBe("My Mac");
    });

    test("a host that isn't a name or an address is dropped; with none left, the link is refused", () => {
        expect(readCode(link({ ...good, h: "10.0.0.2,evil host/../" }))?.hosts).toEqual(["10.0.0.2"]);
        expect(readCode(link({ ...good, h: "a b" }))).toBeUndefined();
    });

    test("another version, a bad port, pin or code, or another link is refused", () => {
        expect(readCode(link({ ...good, v: "2" }))).toBeUndefined();
        for (const p of ["0", "65536", "80.5", "x"]) expect(readCode(link({ ...good, p }))).toBeUndefined();
        expect(readCode(link({ ...good, f: "short" }))).toBeUndefined();
        expect(readCode(link({ ...good, c: "has space in it!!" }))).toBeUndefined();
        expect(readCode("https://example.com/pair?v=1")).toBeUndefined();
        expect(readCode("cavvy://dev?url=ws://127.0.0.1:1/ws")).toBeUndefined();
    });
});

describe("a server's pair= line", () => {
    test("is found among what else the script printed", () => {
        expect(readPairing(`starting cavvy\npair={"code":"${CODE}","port":43121,"protocol":1,"build":"x"}\n`)).toEqual({ code: CODE, port: 43121, protocol: 1 });
        expect(readPairing(`pair={"code":"${CODE}","port":43121}`)).toEqual({ code: CODE, port: 43121, protocol: undefined });
    });

    test("one that's missing, malformed or out of range is refused", () => {
        expect(readPairing("no pairing here")).toBeUndefined();
        expect(readPairing("pair={not json")).toBeUndefined();
        expect(readPairing(`pair={"code":"short","port":43121}`)).toBeUndefined();
        expect(readPairing(`pair={"code":"${CODE}","port":70000}`)).toBeUndefined();
        expect(readPairing(`pair={"code":"${CODE}","port":"43121"}`)).toBeUndefined();
    });
});
