// What a request says outside the phone's app, and which can be allowed from there (mobile/core/src/outside.ts).
import { expect, test } from "bun:test";
import type { FileDiff, Interaction } from "../src/server/protocol";
import { outsideWords, sendAnswer } from "../mobile/core/src/outside";

type Permission = Extract<Interaction, { kind: "permission" }>;
const ask = (more: Partial<Permission>, card: Record<string, unknown> = {}) => outsideWords({ id: "a", kind: "permission", toolName: "Bash", heading: "", title: "", options: [], ...more } as unknown as Permission, { lines: [], ...card }, 38, 8);
const diff = (lines: ["add" | "del" | "ctx", string][], more: Partial<FileDiff> = {}): FileDiff => ({ path: "a.txt", status: "modified", added: lines.filter((l) => l[0] === "add").length, removed: lines.filter((l) => l[0] === "del").length, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: lines.map(([t, text]) => ({ t, text })) }], ...more });

test("a command that's written out whole can be allowed there", () => {
    expect(ask({ command: "bun test" }, { before: "Run ", code: "bun test" })).toEqual({ detail: "bun test", it: "a" });
    // Too long for the room, or with something in it that doesn't show.
    expect(ask({ command: "x ".repeat(400) }, { command: "x ".repeat(400) }).it).toBeUndefined();
    expect(ask({ command: "ls \u202e; rm -r x" }, { command: "ls ; rm -r x" }).it).toBeUndefined();
    const spaced = `echo x\n${" ".repeat(38 * 7)}x`;
    expect(ask({ command: spaced }, { command: spaced }).it).toBeUndefined();
    // Dangerous, or with more to say than the command.
    expect(ask({ command: "ls" }, { code: "ls", danger: "Looks destructive." }).it).toBeUndefined();
    expect(ask({ command: "ls" }, { code: "ls", lines: ["It gets `$TOKEN` in its environment."] }).it).toBeUndefined();
});

test("a command asked about for more than what it says is answered in the app", () => {
    expect(ask({ command: "npm test", description: "Run the tests", reason: "Run the tests" }, { code: "npm test" }).it).toBe("a");
    expect(ask({ command: "npm test", description: "Run the tests", reason: "It opens network access to example.com." }, { code: "npm test" })).toEqual({ detail: "npm test", it: undefined });
});

test("a small edit says its file and its lines, and can be allowed there; a larger one only its file", () => {
    const small = { toolName: "Edit", diff: diff([["ctx", "one"], ["del", "two"], ["add", "2"]]) };
    expect(ask(small, { before: "Edit ", code: "a.txt" })).toEqual({ detail: "Edit a.txt\n  one\n\u2212 two\n+ 2", it: "a" });
    // The lines around it say where it is: without room for them, it's answered in the app.
    const around = diff([...Array.from({ length: 9 }, (): ["ctx", string] => ["ctx", "x"]), ["add", "2"]]);
    expect(ask({ toolName: "Edit", diff: around }, { before: "Edit ", code: "a.txt" })).toEqual({ detail: "Edit a.txt\n+ 2", it: undefined });
    // Those that are indented take their room.
    expect(ask({ toolName: "Edit", diff: diff([["ctx", `${" ".repeat(300)}x`], ["add", "2"]]) }, { before: "Edit ", code: "a.txt" }).it).toBeUndefined();
    // A notebook's edit clears what its cell had shown, which its lines don't say.
    expect(ask({ ...small, toolName: "NotebookEdit" }, { before: "Edit ", code: "a.txt" }).it).toBeUndefined();
    expect(ask({ toolName: "Edit", diff: diff(Array.from({ length: 30 }, () => ["add", "x"])) }, { before: "Edit ", code: "a.txt" })).toEqual({ detail: "Edit a.txt", it: undefined });
    // Cut short, or not text: what's missing isn't written there.
    expect(ask({ toolName: "Edit", diff: diff([["add", "x"]], { truncated: true }) }, { before: "Edit ", code: "a.txt" }).it).toBeUndefined();
    expect(ask({ toolName: "Edit", diff: diff([], { note: "Too big" }) }, { before: "Edit ", code: "a.txt" }).it).toBeUndefined();
});

test("anything else is said, and answered in the app", () => {
    expect(ask({ toolName: "WebFetch", url: "https://example.com" }, { before: "Fetch a web page", body: "https://example.com" })).toEqual({ detail: "https://example.com", it: undefined });
    expect(ask({ toolName: "Thing" }, { before: "Use a tool" })).toEqual({});
});

test("an answer from outside: what came of it, and nothing sent once it was given up", async () => {
    const now = async () => undefined, never = () => new Promise(() => undefined), fails = (e: object) => async () => { throw e; };
    const soon = () => Date.now() + 1000;
    expect(await sendAnswer(now, now, soon())).toBe("yes");
    expect(await sendAnswer(now, fails({ code: "expired" }), soon())).toBe("gone");
    expect(await sendAnswer(now, fails({ code: "disconnected", message: "Not connected" }), soon())).toBe("no");
    expect(await sendAnswer(now, fails({ code: "disconnected", message: "Connection lost" }), soon())).toBe("unsure");
    expect(await sendAnswer(now, fails({ code: "busy" }), soon())).toBe("no");
    expect(await sendAnswer(now, never, soon(), 20)).toBe("unsure");
    expect(await sendAnswer(fails({}), now, soon())).toBe("no");
    // Opened only after it was given up: it isn't sent then.
    let sent = 0;
    expect(await sendAnswer(() => Bun.sleep(60), async () => sent++, soon(), 20)).toBe("no");
    await Bun.sleep(80);
    expect(sent).toBe(0);
});
