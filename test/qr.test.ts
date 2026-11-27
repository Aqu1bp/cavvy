// The QR encoder (src/util/qr.ts): the spec's own numbers, and whole symbols
// that a real decoder read back (macOS CoreImage's CIDetector, when these
// vectors were made: every version from 1 to 40 and each mask decoded).

import { describe, expect, test } from "bun:test";
import { createHash } from "crypto";
import { dataCodewords, formatBits, qrEncode, qrPath, rsDivisor, rsRemainder } from "../src/util/qr";

const rows = (t: string, o?: { mask?: number }) => qrEncode(t, o).map((r) => r.map((v) => (v ? "1" : "0")).join(""));

describe("the spec's numbers", () => {
    test("Reed-Solomon: HELLO WORLD at 1-M (thonky.com's worked example)", () => {
        expect(rsRemainder([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], rsDivisor(10))).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
    });

    test("format information for M, each mask (ISO/IEC 18004 table C.1)", () => {
        expect([0, 1, 2, 3, 4, 5, 6, 7].map((m) => formatBits(m).toString(2).padStart(15, "0"))).toEqual([
            "101010000010010",
            "101000100100101",
            "101111001111100",
            "101101101001011",
            "100010111111001",
            "100000011001110",
            "100111110010111",
            "100101010100000",
        ]);
    });

    test("data codewords at M by version", () => {
        expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 40].map(dataCodewords)).toEqual([16, 28, 44, 64, 86, 108, 124, 154, 182, 216, 669, 2334]);
    });
});

describe("symbols", () => {
    test("HELLO WORLD in byte mode: version 1, as decoded", () => {
        const want = ["1fd97f", "104241", "174a5d", "17525d", "175d5d", "105241", "1fd57f", "001300", "117ef9", "02170f", "07e6d2", "1f1880", "1f5566", "0015eb", "1fdd5a", "104bb3", "175ac6", "17491b", "174e38", "104280", "1fdff5"];
        expect(rows("HELLO WORLD").map((r) => parseInt(r, 2).toString(16).padStart(6, "0"))).toEqual(want);
    });

    test("a pairing link: version 8, as decoded", () => {
        const url = "cavvy://pair?v=1&n=My%20Mac&h=192.168.1.20,My-Mac.local&p=47815&f=8IiXcL0U8_ls1Vvy3YVdDjLOf9jDLB9Oa0csbAQNEOY&c=Zx9Qp2Lk8Rt5Wm3Yb7Nc1A";
        const r = rows(url);
        expect(r.length).toBe(49);
        expect(createHash("sha256").update(r.join("\n")).digest("hex")).toBe("8774e351a55048480e59894971c7fe9d8c5e4ff1a30e9dca6ed78c3bb42011fa");
    });

    test("the smallest version the text fits", () => {
        // Version 1 at M holds 14 bytes in byte mode.
        expect(qrEncode("a".repeat(14)).length).toBe(21);
        expect(qrEncode("a".repeat(15)).length).toBe(25);
        // Version 40 at M holds 2331 bytes.
        expect(qrEncode("a".repeat(2331)).length).toBe(177);
        expect(() => qrEncode("a".repeat(2332))).toThrow();
    });

    test("finder patterns, timing and the dark module", () => {
        for (const v of [1, 7, 20]) {
            const m = qrEncode("x".repeat(Math.max(1, dataCodewords(v) - 3)), { mask: 3 });
            const s = m.length;
            expect(s).toBe(v * 4 + 17);
            const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"];
            const at = (x: number, y: number) => Array.from({ length: 7 }, (_, j) => m[y + j]!.slice(x, x + 7).map((b) => (b ? "1" : "0")).join(""));
            expect(at(0, 0)).toEqual(finder);
            expect(at(s - 7, 0)).toEqual(finder);
            expect(at(0, s - 7)).toEqual(finder);
            for (let i = 8; i < s - 8; i++) expect(m[6]![i]).toBe(i % 2 === 0);
            expect(m[s - 8]![8]).toBe(true);
        }
    });

    test("multi-byte text is UTF-8", () => {
        // 15 characters, 25 bytes: past version 1's 14.
        expect(qrEncode("ünïcödé ✓ 日本語").length).toBe(25);
    });

    test("an SVG path of runs of dark modules, offset by the quiet zone", () => {
        const d = qrPath([
            [true, true, false],
            [false, true, false],
        ]);
        expect(d).toBe("M4 4h2v1h-2zM5 5h1v1h-1z");
    });
});
