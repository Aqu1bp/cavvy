import { expect, test } from "bun:test";
import type { AgentRun, Block, TurnPlace } from "../src/server/protocol";
import { cardShape, incompleteLine, placeRows, placeSub, placesTotal, workers } from "../gui/src/lib/turn-places";

const place = (name: string, files: number, o: Partial<TurnPlace> = {}): TurnPlace => ({ path: `/work/repo/.claude/worktrees/${name}`, branch: `agent/${name}`, files, added: files * 10, removed: files, ...o });
const tool = (id: string, name: string, input: Record<string, unknown>): Block => ({ t: "tool", id, name, title: name, status: "ok", input }) as Block;
const agent = (id: string, description: string, turnId: string, blocks: Block[], model?: string): AgentRun => ({ id, turnId, description, agentType: "general-purpose", status: "done", startedAt: 0, toolCount: blocks.length, tokens: 0, blocks, ...(model ? { model } : {}) }) as AgentRun;

test("the card shows the folder's files, one worktree's files, or a row per place", () => {
    const own = { files: 2, added: 12, removed: 2 };
    expect(cardShape(own, [])).toBe("files");
    expect(cardShape(undefined, [place("home", 35)])).toBe("worktree");
    expect(cardShape(own, [place("home", 35)])).toBe("places");
    expect(cardShape(undefined, [place("home", 35), place("errors", 7)])).toBe("places");
});

test("a place's second line: its branch and its commits, the branch not said twice where the folder has its name", () => {
    expect(placeSub(place("home", 1))).toBe("agent/home");
    expect(placeSub(place("home", 1, { commits: 2 }))).toBe("agent/home · 2 commits");
    expect(placeSub(place("wta", 1, { branch: "wta" }))).toBe("");
    expect(placeSub(place("wta", 1, { branch: "wta", commits: 1 }))).toBe("1 commit");
    expect(placeSub({ path: "/work/repo", main: true, branch: "main" })).toBe("main");
    expect(placeSub({ path: "/work/repo/.claude/worktrees/x" })).toBe("");
});

test("rows: the session's own folder first, then the other places by files, then lines", () => {
    const own = { files: 2, added: 12, removed: 2 };
    const rows = placeRows(own, [place("skill", 3), place("home", 35), place("errors", 7), place("tie", 7, { added: 900 })]);
    expect(rows.map((r) => (r.own ? "own" : r.place.branch))).toEqual(["own", "agent/home", "agent/tie", "agent/errors", "agent/skill"]);
    expect(placesTotal(rows)).toEqual({ files: 54, added: 12 + 350 + 900 + 70 + 30, removed: 2 + 35 + 7 + 7 + 3 });
    // A place whose counts couldn't be read sorts last and counts nothing.
    expect(placeRows(undefined, [{ path: "/work/repo/.claude/worktrees/slow" }, place("home", 1)]).map((r) => r.place.files)).toEqual([1, undefined]);
});

test("who worked where: the turn's sub-agents by the paths their calls name, and the session itself as You", () => {
    const places = [place("home", 35), place("errors", 7), place("idle", 1)];
    const map = workers(places, {
        turnId: "t1",
        own: "claude-code",
        provider: (a) => a.model?.split(":")[0],
        blocks: [tool("b1", "Edit", { file_path: "/work/repo/.claude/worktrees/home/a.ts" })],
        agents: [
            agent("a1", "Port Home", "t1", [tool("x1", "Bash", { command: "cd /work/repo/.claude/worktrees/home && bun test" })]),
            agent("a2", "Error cards", "t1", [tool("x2", "Write", { file_path: "/work/repo/.claude/worktrees/errors/E.tsx" })], "codex:gpt"),
            // Another turn's agent, even in the same place, isn't this turn's.
            agent("a3", "Earlier", "t0", [tool("x3", "Write", { file_path: "/work/repo/.claude/worktrees/errors/old.ts" })]),
        ],
    });
    expect(map.get(places[0]!.path)?.map((w) => [w.label, w.provider, !!w.you])).toEqual([["You", "claude-code", true], ["Port Home", "claude-code", false]]);
    expect(map.get(places[1]!.path)?.map((w) => [w.label, w.provider])).toEqual([["Error cards", "codex"]]);
    expect(map.has(places[2]!.path)).toBe(false);
});

test("a card's Review opens that worktree on its branch against main, even when it's the one already looked at in another view", async () => {
    const { requestWorktree } = await import("../gui/src/lib/worktree-work");
    const wt = "/work/repo/.claude/worktrees/home";
    // From the session's own folder: that worktree on its branch, the folder's view kept for coming back.
    expect(requestWorktree({ scope: "turn" }, wt)).toEqual({ worktree: wt, scope: "branch", base: undefined, own: { scope: "turn", base: undefined } });
    // Already on it, in its Uncommitted view against another base: back to its branch against main.
    expect(requestWorktree({ worktree: wt, scope: "uncommitted", base: "release", own: { scope: "turn" } }, wt)).toEqual({ worktree: wt, scope: "branch", base: undefined, own: { scope: "turn" } });
    // A place the turn found there already: on what the turn did there.
    expect(requestWorktree({ scope: "uncommitted" }, wt, "turn")).toEqual({ worktree: wt, scope: "turn", base: undefined, own: { scope: "uncommitted", base: undefined } });
});

test("an incomplete snapshot is one line: how many paths it left out, the reasons in the tooltip", () => {
    expect(incompleteLine(["Not captured: vendor/sdk/: Submodule or nested repository contents are not captured."])).toEqual({ text: "1 path not captured", detail: "Not captured: vendor/sdk/: Submodule or nested repository contents are not captured." });
    const many = [...Array.from({ length: 20 }, (_, i) => `Not captured: f${i}: Over 10 MB; not captured, change unknown.`), "5 other paths were not captured."];
    expect(incompleteLine(many).text).toBe("25 paths not captured");
    expect(incompleteLine(["Snapshot exceeded its time budget (2 seconds by default)."])).toEqual({ text: "Snapshot incomplete", detail: "Snapshot exceeded its time budget (2 seconds by default)." });
});

test("a place others worked in too says who, by their session's name now, and where when there are several", async () => {
    const { sharedLine } = await import("../gui/src/lib/turn-places");
    const titles: Record<string, string> = { s2: "Port the home screen" };
    const titleOf = (id: string) => titles[id];
    const home = { path: "/w/repo/.claude/worktrees/home", branch: "feat/home", others: [{ sessionId: "s2", label: "Old name" }] };
    expect(sharedLine([{ path: "/w/repo/.claude/worktrees/quiet" }], titleOf)).toBeUndefined();
    expect(sharedLine([home], titleOf)).toBe("May include changes by Port the home screen, also working in feat/home.");
    // A sub-agent by its own name; a session no longer listed by the name it had.
    const api = { path: "/w/repo/.claude/worktrees/api", others: [{ sessionId: "s3", agentId: "a1", label: "Fix the tests" }, { sessionId: "s4", label: "Gone session" }] };
    expect(sharedLine([home, api], titleOf)).toBe("May include changes by Port the home screen, also working in feat/home; Fix the tests and Gone session, also working in api.");
});

test("others in the session's own folder are named as working in this folder, before the worktrees", async () => {
    const { sharedLine } = await import("../gui/src/lib/turn-places");
    const here = [{ sessionId: "s2", label: "Old name" }];
    expect(sharedLine([], () => "Fix the docs", here)).toBe("May include changes by Fix the docs, also working in this folder.");
    const home = { path: "/w/repo/.claude/worktrees/home", branch: "feat/home", others: [{ sessionId: "s3", agentId: "a", label: "Port Home" }] };
    expect(sharedLine([home], () => "Fix the docs", here)).toBe("May include changes by Fix the docs, also working in this folder; Port Home, also working in feat/home.");
});

test("the note says the main checkout as that, not as its branch", async () => {
    const { sharedLine } = await import("../gui/src/lib/turn-places");
    const main = { path: "/w/cavvy", main: true as const, branch: "main", others: [{ sessionId: "s2", label: "Fix the docs" }] };
    expect(sharedLine([main], () => undefined)).toBe("May include changes by Fix the docs, also working in the main checkout.");
});
