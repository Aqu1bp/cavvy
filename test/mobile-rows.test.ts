// What a turn's work is on the phone: one line for each stretch of it, whose steps open in a panel.
// Exercise the shared layout through the same bundle as the app.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { buildCore } from "../mobile/core/build";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "cavvy-rows-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Row = Record<string, any>;
let of: (calls: object[], how?: { expand?: boolean; flat?: boolean; fold?: string; agents?: object[]; hideLive?: boolean }) => { run: Row[]; steps: Row[]; first: Row };
let items: (turn: object) => Row[];
let tagged: (text: string, said?: string[], command?: boolean) => { text: string; tags?: [number, number][] };
beforeAll(async () => {
    const entry = join(dir, "entry.ts");
    const from = (p: string) => JSON.stringify(join(root, p));
    writeFileSync(entry, `import ${from("mobile/core/src/shims.ts")};
import { groupBlocks } from ${from("gui/src/lib/activity.ts")};
import { turnItems } from ${from("gui/src/lib/turn-layout.ts")};
import { setPrefs } from ${from("gui/src/state/prefs.ts")};
import { setOpen } from ${from("mobile/core/src/folds.ts")};
import { opened, runRows, workRows } from ${from("mobile/core/src/rows.ts")};
import { tagged } from ${from("mobile/core/src/views/turn.ts")};
globalThis.taggedOf = (json) => JSON.stringify(tagged(...JSON.parse(json)));
globalThis.rowsOf = (json) => {
    const { calls, expand, flat, fold, unfold, agents, hideLive } = JSON.parse(json);
    setPrefs("expandActivity", Boolean(expand));
    if (fold) setOpen("s", fold, false);
    if (unfold) setOpen("s", unfold, true);
    const w = { session: "s", flat, agents, hideLive }, items = groupBlocks(calls);
    return JSON.stringify({ run: runRows(w, items), steps: workRows(w, items), first: opened(w, calls[0], calls.slice(1)) });
};
globalThis.itemsOf = (json) => JSON.stringify(turnItems(JSON.parse(json), true));`);
    const script = readFileSync((await buildCore({ entry, outdir: dir, name: "rows.js" })).path, "utf8");
    const nothing = new Proxy({}, { get: () => () => {} });
    const ctx = createContext({ native: nothing, boot: { storage: {}, name: "Phone", locale: "en-US" } });
    runInContext(script, ctx);
    tagged = (text, said = [], command = false) => JSON.parse(runInContext(`taggedOf(${JSON.stringify(JSON.stringify([text, said, command]))})`, ctx));
    items = (turn) => JSON.parse(runInContext(`itemsOf(${JSON.stringify(JSON.stringify(turn))})`, ctx));
    of = (calls, how = {}) => JSON.parse(runInContext(`rowsOf(${JSON.stringify(JSON.stringify({ calls, ...how }))})`, ctx));
}, 30_000);

const call = (id: string, over: object = {}) => ({ t: "tool", id, name: "Bash", input: { command: `echo ${id}`, description: `Say ${id}` }, title: `Bash(echo ${id})`, status: "ok", output: id, startedAt: 1, endedAt: 2, ...over });

test("a stretch of work is one line, and one step alone opens itself", () => {
    const { run } = of([call("a"), call("b")]);
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({ k: "run", id: "run:a", title: "Ran 2 commands" });
    expect(run[0]!.step).toBeUndefined();
    expect(of([call("a")]).run[0]).toMatchObject({ k: "run", title: "Say a", step: ["a"] });
});

test("unfolded, its steps are under it, and one step alone isn't said twice", () => {
    expect(of([call("a"), call("b")], { expand: true }).run.map((r) => r.k)).toEqual(["run", "step", "step"]);
    expect(of([call("a")], { expand: true }).run.map((r) => r.k)).toEqual(["step"]);
});

test("a counted step adds every duration and opens to each different result in order", () => {
    const read = (id: string, output: string, offset = 1) =>
        call(id, { name: "Read", title: "Read(notes)", input: { file_path: "notes", offset }, output, durationMs: 500 });
    const { steps, first } = of([read("a", "first"), read("b", "first"), read("c", "changed"), read("d", "first", 2)], { flat: true });
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ id: "a", times: 4, time: "2s", also: ["b", "c", "d"] });
    expect(first.parts.map((p: Row) => [p.id, p.text])).toEqual([["a:out0", "first"], ["c:out0", "changed"], ["d:out0", "first"]]);
});

test("a step in the panel has its command and what it printed", () => {
    const { first, steps } = of([call("a", { status: "error", output: "no such file" }), call("b")], { flat: true });
    expect(JSON.stringify(first)).toContain("echo a");
    expect(JSON.stringify(first)).toContain("no such file");
    expect(steps.map((r) => r.k)).toEqual(["step", "step"]);
});

test("one command brings the thought before it along", () => {
    const thought = { t: "thinking", id: "th", text: "Check the folder first.", durationMs: 2000 };
    const { run } = of([thought, call("a")]);
    expect(run[0]!.step).toEqual(["a", "th"]);
    expect(JSON.stringify(of([call("a"), thought], { flat: true }).first.parts.at(-1))).toContain("Check the folder first.");
});

test("what was folded where it is opens there again; the rest opens in the panel", () => {
    expect(of([call("a"), call("b")]).run[0]!.here).toBeUndefined();
    expect(of([call("a"), call("b")], { expand: true, fold: "run:a" }).run[0]).toMatchObject({ here: true });
    expect(of([call("c"), call("d")], { fold: "run:c" }).run[0]).toMatchObject({ here: true });
});

test("a turn's work starts with what woke it", () => {
    const turn = { id: "t", status: "done", prompt: { text: "The build finished", wake: true }, blocks: [call("a"), { t: "text", id: "x", text: "It passed." }] };
    expect(items(turn)[0]).toMatchObject({ kind: "block", block: { wake: true, text: "The build finished" } });
    expect(items({ ...turn, prompt: { text: "Hello" } })[0]!.kind).toBe("activity");
});

test("sub-agents under way keep their rows until the last is done", () => {
    const agent = (id: string, status: string) => ({ id, description: id, status, startedAt: 1, ...(status === "done" ? { endedAt: 2 } : {}) });
    const calls = [call("a"), call("x", { name: "Agent", agent: true }), call("y", { name: "Agent", agent: true, status: "running" })];
    const one = of(calls, { hideLive: true, agents: [agent("x", "done"), agent("y", "running")] }).run;
    expect(one.map((r) => [r.k, r.title ?? r.verb ?? r.name])).toEqual([["run", "Say a"], ["step", "Running 2 sub-agents"], ["agent", "x"], ["agent", "y"]]);
    // A non-agent call with a matching ID and a run from elsewhere don't join this group.
    const agents = [agent("a", "running"), agent("x", "done"), agent("other", "running"), agent("y", "running")];
    expect(of(calls, { hideLive: true, agents }).run).toEqual(one);
    // Folded, the line over them still says whose it is.
    expect(one[1]).toMatchObject({ live: true, of: ["x", "y"] });
    expect(of([calls[0]!, calls[1]!, { ...calls[2], status: "ok" }], { agents: [agent("x", "done"), agent("y", "done")] }).run.map((r) => r.k)).toEqual(["run"]);
});

test("what you answered is a row of its own for each question, opening to it", () => {
    const ask = { t: "tool", id: "q", name: "AskUserQuestion", input: { questions: [{ question: "Which fruit?" }, { question: "How many?" }] }, title: "Ask", status: "ok", answers: [{ question: "Which fruit?", answer: "Pear" }, { question: "How many?", answer: "", attached: "list.txt" }] };
    expect(of([ask]).steps).toEqual([{ k: "answer", id: "q", d: 0, before: "You chose", said: "Pear" }, { k: "answer", id: "q:1", d: 0, before: "You attached", said: "list.txt" }]);
    expect(of([{ ...ask, id: "old", input: { question: "Which fruit?" }, answers: undefined, summary: "Pear" }]).steps).toMatchObject([{ k: "answer", said: "Pear" }]);
    // Codex's: it has no call for its question.
    expect(of([{ t: "notice", id: "n", level: "info", text: "You answered: Pear", answered: { question: "Which fruit?", answer: "Pear" } }]).steps).toMatchObject([{ k: "answer", id: "n", said: "Pear" }]);
    // Its attachments: a few, and all of them once it's open.
    const shots = { ...ask, id: "shots", imageKeys: ["a", "b", "c", "d"] };
    const keys = (how = {}) => of([shots], how).steps.find((r) => r.images)?.images.keys.length;
    expect(keys()).toBe(3);
    expect(keys({ unfold: "shots:1" })).toBe(4);
    // Skipped, it's a step like any other.
    expect(of([{ ...ask, id: "no", answers: undefined, summary: "Dismissed", status: "denied" }]).steps.some((r) => r.k === "answer")).toBe(false);
});

test("a sent message's tags lose their quotes and say where they are", () => {
    const { text, tags } = tagged('is @"The list jumps" real? see @src/a.ts, not @someone', ["Attached src/a.ts"]);
    expect(text).toBe("is @The list jumps real? see @src/a.ts, not @someone");
    expect(tags!.map(([a, b]) => text.slice(a, b))).toEqual(["@The list jumps", "@src/a.ts"]);
    expect(tagged("mail me@example.com")).toEqual({ text: "mail me@example.com" });
});

test("a sent command's name is marked, with what it tags; words that start with a slash aren't", () => {
    const { text, tags } = tagged('/fix @"The list jumps" now', [], true);
    expect(tags!.map(([a, b]) => text.slice(a, b))).toEqual(["/fix", "@The list jumps"]);
    expect(tagged("/autocompact 300k", [], true)).toEqual({ text: "/autocompact 300k", tags: [[0, 12]] });
    expect(tagged("/tmp is full")).toEqual({ text: "/tmp is full" });
});

test("work rows show one commit subject, one read verb and a useful failure", () => {
    const row = (tool: object) => of([call("word", tool)]).steps[0]!;
    const message = "Keep this";
    expect(row({ name: "GitCommit", input: { message }, summary: "abc123 Keep this" })).toMatchObject({ arg: message, meta: "abc123" });
    expect(row({ name: "Read", title: "Read(log)", summary: "Read 7 lines" })).toMatchObject({ verb: "Read", meta: "7 lines" });
    expect(row({ name: "Read", status: "error" }).meta).toBe("Failed");
    expect(row({ name: "Read", status: "denied" }).meta).toBe("Declined");
    expect(row({ name: "Edit", status: "error", output: "old_string was not found. More advice." })).toMatchObject({
        meta: "Failed", tail: "The text to replace was not found.",
    });
});
