// Text handed back for a session's box on the phone (mobile/src/composer/draft-back.ts): a kept draft isn't put in
// twice, two waiting go in together, and only one the machine doesn't keep holds its session open.

import { describe, expect, test } from "bun:test";
import { arriving, keepsDrafts, mergeBack, onlyHere, type DraftBack } from "../mobile/src/composer/draft-back";

const back = (o: Partial<DraftBack>): DraftBack => ({ text: "hi", after: false, at: 1, ...o });

describe("a draft arriving", () => {
    test("one without an id (an older machine) always goes in", () => {
        expect(arriving(undefined, back({ ids: ["a"] }), () => true)).toBe("take");
    });
    test("one already in a box is said taken again, not put in twice", () => {
        expect(arriving("a", undefined, (id) => id === "a")).toBe("retell");
    });
    test("one waiting already (sent again as the session opened) is ignored", () => {
        expect(arriving("a", back({ ids: ["a"] }), () => false)).toBe("ignore");
        expect(arriving("b", back({ ids: ["a"] }), () => false)).toBe("take");
    });
});

describe("two waiting for one box", () => {
    test("join as the desktop joins them, ids kept", () => {
        const m = mergeBack(back({ text: "one", ids: ["a"], images: [{ mediaType: "image/png", data: "x" }] }), back({ text: "two", ids: ["b"], after: true, at: 2 }));
        expect(m.text).toBe("one\ntwo");
        expect(m.ids).toEqual(["a", "b"]);
        expect(m.images).toHaveLength(1);
        expect(m.after).toBe(true);
        expect(m.at).toBe(2);
        expect(onlyHere(m)).toBe(false);
    });
    test("with one the machine doesn't keep: only the phone has it", () => {
        expect(onlyHere(mergeBack(back({ ids: ["a"] }), back({})))).toBe(true);
        expect(onlyHere(mergeBack(back({}), back({ ids: ["a"] })))).toBe(true);
    });
    test("nothing waiting: the new one as it is", () => {
        const b = back({ ids: ["a"] });
        expect(mergeBack(undefined, b)).toBe(b);
    });
});

test("only the phone has one without ids", () => {
    expect(onlyHere(undefined)).toBe(false);
    expect(onlyHere(back({}))).toBe(true);
    expect(onlyHere(back({ ids: ["a"] }))).toBe(false);
});

test("a machine keeps drafts when its hello lists the feature", () => {
    expect(keepsDrafts({ features: ["session.drafts.kept"] })).toBe(true);
    expect(keepsDrafts({ features: ["session.create.intent"] })).toBe(false);
    expect(keepsDrafts({})).toBe(false);
    expect(keepsDrafts(undefined)).toBe(false);
});
