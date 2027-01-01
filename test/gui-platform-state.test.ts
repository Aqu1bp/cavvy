import { expect, test } from "bun:test";
import { createWindowKey, tagId } from "../gui/src/lib/platform-state";
import { canOpenExternal, isWebUrl } from "../src/util/web-url";

test("only web links work for sign-in, and the apps can open mail too", () => {
    for (const link of ["HTTP://localhost:3412/", "https://example.com/?one=1&two=2"]) {
        expect(canOpenExternal(link)).toBe(true);
        expect(isWebUrl(link)).toBe(true);
    }
    expect(canOpenExternal("mailto:me@example.com")).toBe(true);
    expect(isWebUrl("mailto:me@example.com")).toBe(false);
    expect(isWebUrl("https://")).toBe(false);
    for (const link of ["file:///tmp/example", "custom:open", "javascript:void(0)", "", "//example.com", undefined, ["https://example.com"]]) {
        expect(canOpenExternal(link)).toBe(false);
        expect(isWebUrl(link)).toBe(false);
    }
});

test("a terminal key survives reloads in its store and repairs malformed keys once", () => {
    const entries = new Map([["cavvy.window", "stale"]]);
    let writes = 0;
    const store = () => ({
        getItem: (k: string) => entries.get(k) ?? null,
        setItem(k: string, v: string) {
            writes++;
            entries.set(k, v);
        },
    });
    const key = createWindowKey(store);
    const original = key();
    expect(original).toMatch(/^[0-9a-f]{32}$/);
    expect(entries.get("cavvy.window")).toBe(original);
    expect(createWindowKey(store)()).toBe(original);
    expect(writes).toBe(1);
    entries.clear();
    expect(key()).toBe(original);
    expect(createWindowKey(store)()).not.toBe(original);
});

test("a window that can't access storage keeps ownership until it closes", () => {
    const key = createWindowKey(() => { throw new Error("Storage disabled"); });
    const first = key();
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(key()).toBe(first);
});

test("a notification replaces the one from a previous version", () => {
    expect(tagId("machine:desktop:session")).toBe(459439109);
});
