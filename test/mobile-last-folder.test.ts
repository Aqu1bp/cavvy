// Where the phone's new session starts (mobile/src/sessions/last-folder.ts): the last folder, as the machine names
// it, only while it's the same Cavvy; each folder listed once.

import { describe, expect, test } from "bun:test";
import type { ProjectInfo } from "../src/server/protocol";
import { onceEach, samePath, serverOf, settleFolder } from "../mobile/src/sessions/last-folder";

const p = (path: string) => ({ path, name: path.split("/").pop()!, exists: true, trusted: true, needsTrust: [], git: true }) as ProjectInfo;
const hello = { user: "me", host: "mac", home: "/Users/me/.cavvy", platform: "darwin" };
const here = serverOf(hello);

describe("one folder, two names", () => {
    test("on a Mac, /private/var is /var", () => {
        expect(samePath("/private/var/x/acme", "/var/x/acme", "darwin")).toBe(true);
        expect(samePath("/private/tmp/a", "/tmp/a", "darwin")).toBe(true);
        expect(samePath("/private/varnish/a", "/varnish/a", "darwin")).toBe(false);
        expect(samePath("/private/var/x", "/var/x", "linux")).toBe(false);
    });
    test("listed once, the first name kept", () => {
        expect(onceEach([p("/var/x/acme"), p("/private/var/x/acme"), p("/Users/me/app")], "darwin").map((x) => x.path)).toEqual(["/var/x/acme", "/Users/me/app"]);
    });
});

describe("the folder to start in", () => {
    const recent = [p("/var/x/acme"), p("/Users/me/app")];
    test("the remembered one, as the machine lists it", () => {
        expect(settleFolder({ cwd: "/private/var/x/acme", server: here }, recent, hello)).toBe("/var/x/acme");
        expect(settleFolder("/Users/me/app", recent, hello)).toBe("/Users/me/app");
    });
    test("one not listed: kept only on the same Cavvy", () => {
        expect(settleFolder({ cwd: "/Users/me/other", server: here }, recent, hello)).toBe("/Users/me/other");
        expect(settleFolder({ cwd: "/Users/me/other", server: "me@mac:/tmp/demo/home" }, recent, hello)).toBe("/var/x/acme");
        // Kept before the Cavvy was kept with it: can't tell, so the machine's latest.
        expect(settleFolder("/var/old-demo/acme", recent, hello)).toBe("/var/x/acme");
    });
    test("nothing remembered, nothing listed", () => {
        expect(settleFolder(undefined, recent, hello)).toBe("/var/x/acme");
        expect(settleFolder({ cwd: "/a", server: "elsewhere" }, [], hello)).toBeUndefined();
    });
});
