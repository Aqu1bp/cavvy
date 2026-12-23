// What a request says outside the phone's app, and which can be allowed from there (mobile/core/src/outside.ts).
import { expect, test } from "bun:test";
import type { FileDiff, Interaction } from "../src/server/protocol";
import { outsideWords } from "../mobile/core/src/outside";

type Permission = Extract<Interaction, { kind: "permission" }>;
const ask = (more: Partial<Permission>, card: Record<string, unknown> = {}) => outsideWords({ id: "a", kind: "permission", toolName: "Bash", heading: "", title: "", options: [], ...more } as unknown as Permission, { lines: [], ...card }, 38, 8);
const diff = (lines: ["add" | "del" | "ctx", string][], more: Partial<FileDiff> = {}): FileDiff => ({ path: "a.txt", status: "modified", added: lines.filter((l) => l[0] === "add").length, removed: lines.filter((l) => l[0] === "del").length, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: lines.map(([t, text]) => ({ t, text })) }], ...more });

test("a command that's written out whole can be allowed there", () => {
    expect(ask({ command: "bun test" }, { before: "Run ", code: "bun test" })).toEqual({ detail: "bun test", it: "a" });
    // Too long for the room, or with something in it that doesn't show.
    expect(ask({ command: "x ".repeat(400) }, { command: "x ".repeat(400) }).it).toBeUndefined();
    expect(ask({ command: "ls \u202e; rm -r x" }, { command: "ls ; rm -r x" }).it).toBeUndefined();
    // Dangerous, or with more to say than the command.
    expect(ask({ command: "ls" }, { code: "ls", danger: "Looks destructive." }).it).toBeUndefined();
    expect(ask({ command: "ls" }, { code: "ls", lines: ["It gets `$TOKEN` in its environment."] }).it).toBeUndefined();
});

test("a small edit says its file and its lines, and can be allowed there; a larger one only its file", () => {
    const small = { toolName: "Edit", diff: diff([["ctx", "one"], ["del", "two"], ["add", "2"]]) };
    expect(ask(small, { before: "Edit ", code: "a.txt" })).toEqual({ detail: "Edit a.txt\n\u2212 two\n+ 2", it: "a" });
    expect(ask({ toolName: "Edit", diff: diff(Array.from({ length: 30 }, () => ["add", "x"])) }, { before: "Edit ", code: "a.txt" })).toEqual({ detail: "Edit a.txt", it: undefined });
    // Cut short, or not text: what's missing isn't written there.
    expect(ask({ toolName: "Edit", diff: diff([["add", "x"]], { truncated: true }) }, { before: "Edit ", code: "a.txt" }).it).toBeUndefined();
    expect(ask({ toolName: "Edit", diff: diff([], { note: "Too big" }) }, { before: "Edit ", code: "a.txt" }).it).toBeUndefined();
});

test("anything else is said, and answered in the app", () => {
    expect(ask({ toolName: "WebFetch", url: "https://example.com" }, { before: "Fetch a web page", body: "https://example.com" })).toEqual({ detail: "https://example.com", it: undefined });
    expect(ask({ toolName: "Thing" }, { before: "Use a tool" })).toEqual({});
});
