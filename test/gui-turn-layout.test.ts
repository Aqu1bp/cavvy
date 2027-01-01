import { expect, test } from "bun:test";
import type { Block, ToolBlock, Turn } from "../src/server/protocol";
import { hasReply, replyText } from "../src/transcript/response";
import { itemHasPart, runImages, runStats } from "../gui/src/lib/activity";
import { workSegments } from "../gui/src/lib/live-line";
import { promptNotices, sameLog, turnEnd, turnFooter, turnItems, wakeNotice, workLog } from "../gui/src/lib/turn-layout";

const tool = (id: string): ToolBlock => ({ t: "tool", name: "Read", title: "Read", id, status: "ok" });
const text = (id: string): Block => ({ t: "text", id, text: id });
const notice = (id: string): Block => ({ t: "notice", level: "info", id, text: id });
const log = (...blocks: Block[]) => workLog(workSegments(turnItems({ id: "t", blocks, status: "done" }, true)));

test("Find can open a run by a tool or the thought between its tools", () => {
    const blocks: Block[] = [tool("a"), { t: "thinking", id: "thought", text: "Check" }, tool("b"), text("reply")];
    const [run, answer] = turnItems({ id: "t", blocks, status: "done" }, true);
    for (const part of ["a", "thought", "b"]) {
        expect(itemHasPart(run!, part)).toBe(true);
        expect(itemHasPart(answer!, part)).toBe(false);
    }
    expect(itemHasPart(answer!, "reply")).toBe(true);
    expect(itemHasPart(run!, "reply")).toBe(false);
    expect(itemHasPart(run!, "absent")).toBe(false);
});

test("only the notices in the turn tell a sent prompt about attached files", () => {
    const first = notice("Attached a.ts");
    const blocks = [first, text("Attached other.ts"), tool("b"), notice("Attached c.ts")];
    expect(promptNotices(blocks)).toEqual(["Attached a.ts", "Attached c.ts"]);
    expect(promptNotices([])).toEqual([]);
});

test("copy keeps every text block in order and keeps other work off the clipboard", () => {
    const blocks: Block[] = [notice("private"), text("  "), tool("hidden"), { t: "thinking", id: "t", text: "thinking" }];
    expect(hasReply(blocks)).toBe(false);
    blocks.push(text("first  "), text(""), tool("second tool"), text("  last\n"));
    expect(hasReply(blocks)).toBe(true);
    expect(replyText(blocks)).toBe("  \n\nfirst  \n\n\n\n  last\n");
});

test("a limit that stopped the turn stands alone until there is text to copy", () => {
    const t: Turn = {
        id: "turn", status: "error", endedAt: 1000,
        blocks: [{ t: "notice", id: "card", level: "error", text: "Stopped", limit: { provider: "test", name: "Test", accountId: "test" } }, text("   ")],
    };
    expect(turnEnd(t, {})).toBeUndefined();
    expect(turnFooter(t, true)).toBeUndefined();
    t.blocks.unshift(text("Partial"));
    expect(turnEnd(t, {})).toBeUndefined();
    expect(turnFooter(t, true)).toEqual({ copy: true, fork: true, at: 1000 });
    expect(turnFooter({ ...t, archived: true }, true)).toEqual({ copy: true, fork: false, at: 1000 });
    t.blocks = [{ t: "notice", id: "switch", level: "error", text: "Switched", account: { provider: "test", cli: "Test", name: "Other", how: "native" } }];
    expect(turnEnd(t, {})).toBe("Stopped with an error");
    expect(turnFooter(t, false)).toEqual({ copy: false, fork: false, at: 1000 });
});

test("only a stopped turn checks the fate of its background commands", () => {
    const state = { get backgroundTasks(): never { throw new Error("read background tasks"); } };
    const t: Turn = { id: "turn", status: "done", blocks: [tool("call")] };
    expect(turnEnd(t, state)).toBeUndefined();
    expect(turnFooter(t, false)).toBeUndefined();
    expect(turnEnd({ ...t, status: "denied" }, state)).toBe("Stopped after a declined tool call");
    expect(turnEnd({ ...t, status: "aborted" }, {})).toBe("Stopped");
});

test("the leading line stays above the log, and the answer and later notices remain outside", () => {
    const layout = log(notice("first"), tool("a"), text("interim"), tool("b"), notice("later"), text("answer"));
    expect(layout).toEqual({ lead: 1, inside: [1, 2, 3], outside: [4, 5], all: [1, 2, 3, 4, 5] });
    expect(sameLog(layout, log(notice("first"), tool("a"), text("interim"), tool("b"), notice("later"), text("longer")))).toBe(true);
    expect(sameLog(layout, log(notice("first"), tool("a"), notice("middle"), tool("b"), notice("later"), text("answer")))).toBe(false);
    expect(log(notice("first"), text("answer"))).toEqual({ lead: 0, inside: [], outside: [0, 1], all: [0, 1] });
    // A turn ending on a step still has its last reply outside the log.
    expect(log(tool("a"), text("reply"), tool("b")).outside).toEqual([1]);
});

test("the same wake row folds into work and stays with a reply alone", () => {
    const turn: Turn = { id: "t", status: "running", prompt: { text: "New review", wake: true }, blocks: [] };
    const wake = wakeNotice(turn.prompt);
    expect(turnItems(turn, true, wake)).toEqual([]);
    turn.blocks.push(tool("a"));
    const first = turnItems(turn, true, wake);
    expect(first[0]?.kind === "block" && first[0].block).toBe(wake);
    expect(workLog(workSegments(first)).inside).toEqual([0, 1]);
    turn.blocks.push(text("updated"));
    const next = turnItems(turn, true, wake);
    expect(next[0]?.kind === "block" && next[0].block).toBe(wake);
    expect(workLog(workSegments(next)).outside).toEqual([2]);
    turn.blocks.shift();
    expect(workLog(workSegments(turnItems(turn, true))).outside).toEqual([0, 1]);
});

test("a failed or declined tool contributes no edits, and thumbnails keep their source and order", () => {
    const diff = { path: "f", status: "modified" as const, added: 5, removed: 2, hunks: [] };
    const done: ToolBlock[] = [
        { ...tool("first"), diff, imageKeys: ["a", "b"] },
        { ...tool("second"), diff, status: "error", imageKeys: ["c", "d"] },
        { ...tool("third"), diff, status: "denied", get imageKeys(): string[] { throw Error("Unneeded thumbnail"); } },
    ];
    expect(runStats(done)).toEqual({ added: 5, removed: 2, failed: 1, denied: 1 });
    expect(runImages(done).map(({ tool, index }) => tool.imageKeys![index])).toEqual(["a", "b", "c"]);
});
