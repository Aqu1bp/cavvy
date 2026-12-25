// A session's head (its folder, title, first prompt, message count) as the session list reads it: kept while its
// file is the same, read on from where it left off once it's grown, and read again whole once it's been rewritten.
import { afterAll, expect, test } from "bun:test";
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { Session } = await import("../src/agent/session");
const { listSessions } = await import("../src/agent/session-list");
afterAll(() => iso.cleanup());

const say = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as never;
const answer = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] }) as never;

test("a session's head follows its file: grown, renamed, cut short and rewritten in place", () => {
    const cwd = realpathSync(tempDir());
    const s = Session.create(cwd);
    s.push(say("First prompt"));
    s.push(answer("One."));
    const head = () => listSessions(cwd, 10).find((x) => x.id === s.meta.id)!;
    expect([head().messages, head().title]).toEqual([2, "First prompt"]);
    // Grown: read on from the end of its last whole line.
    s.push(say("Second"));
    s.push(answer("Two."));
    expect(head().messages).toBe(4);
    s.setTitle("Renamed");
    expect(head().title).toBe("Renamed");
    // A line not yet whole isn't counted, and is once it is.
    const line = JSON.stringify({ t: "msg", m: answer("Three.") }) + "\n";
    appendFileSync(s.path, line.slice(0, 10));
    expect(head().messages).toBe(4);
    appendFileSync(s.path, line.slice(10));
    expect(head().messages).toBe(5);
    s.release();
    // Rewritten in place (the same file, other bytes before where it was read to): read again from the start.
    const lines = readFileSync(s.path, "utf8").split("\n");
    const firstMessage = lines.findIndex((l) => l.startsWith('{"t":"msg"'));
    writeFileSync(s.path, lines.slice(0, firstMessage + 1).join("\n") + "\n" + "x".repeat(4096) + "\n");
    expect(head().messages).toBe(1);
});

test("after a restart the list comes from the heads kept on disk, still checked against each session's file", async () => {
    const cwd = realpathSync(tempDir());
    const s = Session.create(cwd);
    s.push(say("Kept prompt"));
    s.push(answer("One."));
    expect(listSessions(cwd, 10).find((x) => x.id === s.meta.id)?.messages).toBe(2);
    const { paths } = await import("../src/config/paths");
    const cache = `${paths.home()}/cache/session-heads.json`;
    expect(JSON.parse(readFileSync(cache, "utf8")).version).toBe(1);
    // Grown since it was kept.
    s.push(say("Another"));
    s.release();
    const listed = () => {
        const r = Bun.spawnSync([process.execPath, "-e", `const { listSessions } = await import(${JSON.stringify(new URL("../src/agent/session-list.ts", import.meta.url).pathname)}); console.log(JSON.stringify(listSessions(${JSON.stringify(cwd)}, 10).map((x) => [x.title, x.messages])));`], { env: process.env, stdout: "pipe", stderr: "pipe" });
        return JSON.parse(r.stdout.toString() || "null");
    };
    expect(listed()).toEqual([["Kept prompt", 3]]);
    // Damaged: each session's file is read, as without it.
    writeFileSync(cache, "{not json");
    expect(listed()).toEqual([["Kept prompt", 3]]);
});

test("a long first prompt is kept as its start, the same before a restart as after", () => {
    const cwd = realpathSync(tempDir());
    const s = Session.create(cwd);
    const reminder = `<system-reminder>${"r".repeat(500)}</system-reminder>`;
    s.push(say(`${reminder}Long pasted log ${"y".repeat(10_000)}`));
    s.push(answer("One."));
    // As a restart reads it from the kept heads: the reminder is left out before it's cut.
    expect(listSessions(cwd, 10).find((x) => x.id === s.meta.id)?.title).toBe(`Long pasted log ${"y".repeat(104)}`);
    s.release();
});
