// The diff reader's worktree picker: which worktree each running sub-agent is
// in (src/git/worktree-agents.ts) and each session (gui/src/lib/worktree-work.ts),
// and the reader's choice of worktree, its views, and falling back when the
// worktree goes away.
import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "url";
import type { AgentRun, Block } from "../src/server/protocol";
import { agentsByWorktree, agentWorktree, commandPaths, normalPath, shellWords, toolPaths, worktreeOf } from "../src/git/worktree-agents";
import { followAgent, keepWorktree, ownOnScreen, pickScope, pickWorktree, whereWorks, workingBranch, worktreeStanding, worktreeWork, type ReviewPlace } from "../gui/src/lib/worktree-work";
import { viewLabel, viewMenu } from "../gui/src/lib/review-menu";

const HOME = "/Users/me";
const MAIN = "/Users/me/repo";
const NESTED = "/Users/me/repo/.claude/worktrees/fix";
const TMP = "/private/tmp/ui-thing";
const LISTED = [MAIN, NESTED, TMP];
const NORMAL = LISTED.map((w) => normalPath(w)!);

let n = 0;
const tool = (name: string, input: Record<string, unknown>): Block => ({ t: "tool", id: `t${++n}`, name, title: name, input, status: "ok" });
const text = (t: string): Block => ({ t: "text", id: `x${++n}`, text: t });
const agent = (blocks: Block[], o: Partial<AgentRun> = {}): AgentRun => ({ id: `a${++n}`, turnId: "turn", description: "Fix the parser", agentType: "general-purpose", status: "running", startedAt: 0, toolCount: blocks.length, tokens: 0, blocks, ...o });

describe("paths", () => {
    test("absolute paths are normalized, /private/tmp is /tmp, relative ones don't count", () => {
        expect(normalPath("/private/tmp/a/./b/../c//")).toBe("/tmp/a/c");
        expect(normalPath("/private/var/folders/x")).toBe("/var/folders/x");
        expect(normalPath("/private/tmpfoo")).toBe("/private/tmpfoo");
        expect(normalPath("~/repo/src", HOME)).toBe("/Users/me/repo/src");
        expect(normalPath("~/repo", undefined)).toBeUndefined();
        expect(normalPath("src/a.ts")).toBeUndefined();
    });

    test("a path belongs to the deepest worktree holding it, and not to a folder that merely starts the same", () => {
        expect(worktreeOf("/Users/me/repo/.claude/worktrees/fix/src/a.ts", NORMAL)).toBe(NESTED);
        expect(worktreeOf("/Users/me/repo/src/a.ts", NORMAL)).toBe(MAIN);
        expect(worktreeOf("/Users/me/repo-other/a.ts", NORMAL)).toBeUndefined();
        expect(worktreeOf("/tmp/ui-thing", NORMAL)).toBe("/tmp/ui-thing");
    });

    test("a command's cd, git -C and git worktree add, quoted or not, relative to where it went", () => {
        expect(commandPaths("cd /tmp/a && bun test")).toEqual(["/tmp/a"]);
        // Codex's commands run elsewhere come as a quoted cd.
        expect(commandPaths("cd '/private/tmp/it'\\''s' && ls")).toEqual(["/tmp/it's"]);
        expect(commandPaths('cd "/Users/me/my repo" ; git status')).toEqual(["/Users/me/my repo"]);
        expect(commandPaths("git -C /Users/me/repo log --oneline -3")).toEqual(["/Users/me/repo"]);
        expect(commandPaths("cd /Users/me/repo && git worktree add -b ui/x /private/tmp/ui-x origin/main")).toEqual(["/Users/me/repo", "/tmp/ui-x"]);
        expect(commandPaths("git -C ~/repo worktree add --detach ../wt", HOME)).toEqual(["/Users/me/repo", "/Users/me/wt"]);
        expect(commandPaths("cd /Users/me/repo && cd .claude/worktrees/fix && make")).toEqual(["/Users/me/repo", NESTED]);
        expect(commandPaths("FOO=1 git -c core.x=y -C /tmp/a status")).toEqual(["/tmp/a"]);
        expect(commandPaths("(cd /tmp/a; ls) | head")).toEqual(["/tmp/a"]);
        // Where these go isn't in the words.
        expect(commandPaths("cd $WORK && cd - && cd src && ls")).toEqual([]);
        // Only a command's own cd: an argument named cd isn't one.
        expect(commandPaths("echo cd /tmp/a")).toEqual([]);
        expect(commandPaths("cat /tmp/a/file")).toEqual([]);
    });

    test("a relative cd counts only from where the shell really is: subshells, pushd and popd, and places it can't follow", () => {
        // A subshell's cd doesn't move the shell after it.
        expect(commandPaths("cd /repo && (cd /other); cd src && make")).toEqual(["/repo", "/other", "/repo/src"]);
        expect(commandPaths("cd /repo && echo $(cd /other && pwd) && cd src")).toEqual(["/repo", "/other", "/repo/src"]);
        // popd goes back to where pushd left.
        expect(commandPaths("cd /repo; pushd /other; popd; cd src")).toEqual(["/repo", "/other", "/repo/src"]);
        expect(commandPaths("pushd /a && pushd /b && popd && cd x")).toEqual(["/a", "/b", "/a/x"]);
        // Where it can't follow (a variable, cd -, cd home without one known, an unmatched popd or parenthesis,
        // a pipeline's or background job's own shell), a relative cd after isn't resolved, rather than resolved wrong.
        for (const cmd of ["cd /repo && cd $X && cd src", "cd /repo && cd - && cd src", "cd /repo && cd && cd src", "cd /repo; popd; cd src", "cd /repo; ) cd src", "cd /repo | cd src", "cd /repo & cd src"]) {
            expect(commandPaths(cmd)).toEqual(["/repo"]);
        }
        expect(commandPaths("cd /repo && cd && cd src", "/Users/me")).toEqual(["/repo", "/Users/me", "/Users/me/src"]);
        // Every part of a pipeline runs in a shell of its own, the last one too: the shell after it is where it was before.
        expect(commandPaths("cd /repo; echo x | cd /other; cd src")).toEqual(["/repo", "/other", "/repo/src"]);
        expect(commandPaths("cd /repo; cd /a | cat && cd src")).toEqual(["/repo", "/a", "/repo/src"]);
        // The pushd was the pipeline's shell's, so the outer stack is empty: the popd after it isn't followed.
        expect(commandPaths("cd /repo && pushd /one | cat; popd; cd src")).toEqual(["/repo", "/one"]);
        // A subshell has its own copy of the pushd stack.
        expect(commandPaths("cd /repo; pushd /one; (pushd /two); popd; cd src")).toEqual(["/repo", "/one", "/two", "/repo/src"]);
        expect(commandPaths("cd /repo; pushd /one; (popd; cd x); cd y")).toEqual(["/repo", "/one", "/repo/x", "/one/y"]);
        // A background job is the whole list before its &: the shell goes on from where that list began.
        expect(commandPaths("cd /repo; cd /a && cd b & cd src")).toEqual(["/repo", "/a", "/a/b", "/repo/src"]);
        // A redirection's & isn't a background job, and |& is a pipe.
        expect(commandPaths("cd /repo && bun test 2>&1 | tail; cd src")).toEqual(["/repo", "/repo/src"]);
        expect(commandPaths("cd /repo && make &>/dev/null; cd src")).toEqual(["/repo", "/repo/src"]);
        expect(commandPaths("cd /repo; cd /a |& cat; cd src")).toEqual(["/repo", "/a", "/repo/src"]);
        expect(shellWords("a 2>&1 >|f &>g |& b")).toEqual(["a", "2>&1", ">|f", "&>g", "|", "b"]);
        // cd's own options aren't its folder.
        expect(commandPaths("cd -P /repo && cd -- src")).toEqual(["/repo", "/repo/src"]);
    });

    test("a tool call's folder, command and file, by its input", () => {
        expect(toolPaths({ name: "Read", input: { file_path: "/tmp/a/x.ts" } })).toEqual(["/tmp/a/x.ts"]);
        expect(toolPaths({ name: "Grep", input: { pattern: "x", path: "/tmp/a/src" } })).toEqual(["/tmp/a/src"]);
        expect(toolPaths({ name: "Bash", input: { command: "cd /tmp/a && ls" } })).toEqual(["/tmp/a"]);
        expect(toolPaths({ name: "exec_command", input: { cmd: "ls", workdir: "/tmp/b" } })).toEqual(["/tmp/b"]);
        // A command field that isn't a shell's isn't parsed.
        expect(toolPaths({ name: "mcp__x__run", input: { command: "cd /tmp/a" } })).toEqual([]);
        expect(toolPaths({ name: "Edit", input: { file_path: "src/a.ts" } })).toEqual([]);
    });
});

describe("a sub-agent's worktree", () => {
    test("follows its commands' cd and the files it edits", () => {
        const a = agent([text("Starting"), tool("Read", { file_path: `${MAIN}/AGENTS.md` }), tool("Bash", { command: `cd ${TMP} && bun install` }), tool("Edit", { file_path: "/tmp/ui-thing/src/a.ts" }), tool("Bash", { command: "bun test ./test/a.test.ts" })]);
        expect(agentWorktree(a, NORMAL)).toBe(normalPath(TMP));
    });

    test("a look at another checkout's file doesn't move it; most of its recent calls decide", () => {
        const a = agent([tool("Edit", { file_path: `${NESTED}/a.ts` }), tool("Bash", { command: `cd ${NESTED} && make` }), tool("Read", { file_path: `${MAIN}/README.md` })]);
        expect(agentWorktree(a, NORMAL)).toBe(NESTED);
        // On a tie, the latest.
        const b = agent([tool("Read", { file_path: `${MAIN}/a.ts` }), tool("Read", { file_path: `${TMP}/a.ts` })]);
        expect(agentWorktree(b, NORMAL)).toBe("/tmp/ui-thing");
    });

    test("making a worktree and working in it puts it there", () => {
        const a = agent([tool("Bash", { command: `git -C ${MAIN} worktree add -b agent/x /private/tmp/agent-x` }), tool("Bash", { command: "cd /private/tmp/agent-x && bun install" })]);
        expect(agentWorktree(a, [...NORMAL, "/tmp/agent-x"])).toBe("/tmp/agent-x");
    });

    test("no absolute path in a listed worktree: nowhere", () => {
        expect(agentWorktree(agent([tool("Bash", { command: "ls" }), tool("Read", { file_path: "/etc/hosts" }), text("Done")]), NORMAL)).toBeUndefined();
    });
});

describe("what works in each worktree", () => {
    const sessions = [
        { id: "self", cwd: MAIN, title: "This one", status: "running" as const, settled: false, updatedAt: 9 },
        { id: "s1", cwd: `${MAIN}/src`, title: "Older in main", status: "idle" as const, settled: false, updatedAt: 1 },
        { id: "s2", cwd: MAIN, title: "Running in main", status: "running" as const, settled: false, updatedAt: 2 },
        { id: "s3", cwd: NESTED, title: "Set aside", status: "idle" as const, settled: true, updatedAt: 3 },
        { id: "s4", cwd: "/tmp/ui-thing", title: "", status: "waiting" as const, settled: true, updatedAt: 4 },
        { id: "s5", cwd: "/Users/me/elsewhere", title: "Elsewhere", status: "idle" as const, settled: false, updatedAt: 5 },
    ];

    test("sessions by their folder (not this one, nor set-aside idle ones), running first, with the sub-agents the server found", () => {
        const agents = [{ id: "a1", sessionId: "s9", description: "Port the picker", waiting: false }];
        const work = worktreeWork([{ path: MAIN }, { path: NESTED }, { path: TMP, agents }], sessions, { home: HOME, self: "self" });
        expect(work.get(MAIN)).toEqual({
            sessions: [
                { id: "s2", title: "Running in main", running: true },
                { id: "s1", title: "Older in main", running: false },
            ],
            agents: [],
        });
        expect(work.get(NESTED)).toEqual({ sessions: [], agents: [] });
        // Keyed by the path as listed (/private/tmp), matched as /tmp.
        expect(work.get(TMP)).toEqual({ sessions: [{ id: "s4", title: "New session", running: true }], agents });
    });

    test("running sub-agents by their paths; finished ones and ones from before a reopen aren't working anywhere", () => {
        const working = agent([tool("Bash", { command: `cd ${TMP} && make` })], { description: "Port the picker" });
        const waiting = agent([tool("Edit", { file_path: `${NESTED}/x.ts` })], { status: "waiting", description: "" });
        const done = agent([tool("Bash", { command: `cd ${TMP}` })], { status: "done" });
        const replayed = agent([tool("Bash", { command: `cd ${TMP}` })], { replayed: true });
        const nowhere = agent([tool("Bash", { command: "ls" })]);
        const found = agentsByWorktree(LISTED, [working, waiting, done, replayed, nowhere].map((a) => ({ sessionId: "s1", agent: a })), HOME);
        expect([...found.keys()]).toEqual([TMP, NESTED]);
        expect(found.get(TMP)).toEqual([{ id: working.id, sessionId: "s1", description: "Port the picker", waiting: false }]);
        expect(found.get(NESTED)).toEqual([{ id: waiting.id, sessionId: "s1", description: "Sub-agent", waiting: true }]);
    });
});

describe("where a worktree is against the main branch", () => {
    const base = "origin/main";

    test("ahead, behind, both, or even", () => {
        expect(worktreeStanding({ base, ahead: 2, behind: 0 })).toBe("2 commits ahead of origin/main");
        expect(worktreeStanding({ base, ahead: 1, behind: 0 })).toBe("1 commit ahead of origin/main");
        expect(worktreeStanding({ base, ahead: 0, behind: 6 })).toBe("6 commits behind origin/main");
        expect(worktreeStanding({ base, ahead: 0, behind: 1 })).toBe("1 commit behind origin/main");
        expect(worktreeStanding({ base, ahead: 2, behind: 6 })).toBe("2 ahead, 6 behind origin/main");
        expect(worktreeStanding({ base, ahead: 0, behind: 0 })).toBe("Even with origin/main");
    });

    test("a side that wasn't counted isn't taken for none: no \"Even with\" on the ahead count alone", () => {
        expect(worktreeStanding({ base, ahead: 0 })).toBe("");
        expect(worktreeStanding({ base, ahead: 3 })).toBe("3 commits ahead of origin/main");
        expect(worktreeStanding({ base })).toBe("");
        expect(worktreeStanding({ ahead: 0, behind: 0 })).toBe("");
    });
});

describe("the reader's choice of worktree", () => {
    const own: ReviewPlace = { scope: "last-turn", base: "origin/main" };

    test("another worktree opens on its branch against the default base; back home brings back the session's view", () => {
        const there = pickWorktree(own, TMP);
        expect(there).toEqual({ worktree: TMP, scope: "branch", own: { scope: "last-turn", base: "origin/main" } });
        // Uncommitted stays selectable there; turns and Cavvy edits don't.
        const uncommitted = pickScope(there, "uncommitted");
        expect(uncommitted.scope).toBe("uncommitted");
        expect(pickScope(there, "cavvy")).toBe(there);
        expect(pickScope(there, "last-turn")).toBe(there);
        // Moving on to a third worktree starts on its branch again, and still remembers home.
        const third = pickWorktree({ ...uncommitted, base: "ui/stack" }, NESTED);
        expect(third).toEqual({ worktree: NESTED, scope: "branch", own: { scope: "last-turn", base: "origin/main" } });
        expect(pickWorktree(third, undefined)).toEqual({ scope: "last-turn", base: "origin/main" });
        // Picking the one already shown changes nothing.
        expect(pickWorktree(third, NESTED)).toBe(third);
        expect(pickScope(own, "cavvy")).toEqual({ scope: "cavvy", base: "origin/main" });
    });

    test("falls back to the session's folder when the worktree is removed, its folder is gone, or it's become the session's own", () => {
        const there = pickWorktree(own, TMP);
        const row = (o: Partial<{ path: string; exists: boolean; prunable: string; current: boolean }> = {}) => ({ path: TMP, exists: true, current: false, ...o });
        expect(keepWorktree(there, [row({ path: MAIN, current: true }), row()])).toBe(there);
        expect(keepWorktree(there, undefined)).toBe(there);
        for (const listed of [[row({ path: MAIN, current: true })], [row({ exists: false })], [row({ prunable: "gitdir file points to non-existent location" })], [row({ current: true })]]) {
            expect(keepWorktree(there, listed)).toEqual({ scope: "last-turn", base: "origin/main" });
        }
        // At home, nothing to fall back from.
        expect(keepWorktree(own, [])).toBe(own);
    });

    test("the view menu picks as the old controls did: a worktree, then its views, then home again", () => {
        const turns = [{ id: 1, prompt: "Fix it", startedAt: 1, endedAt: 2 }];
        const menu = (place: ReviewPlace, turnId?: number) => viewMenu({ place, turnId, repo: true, turns, busy: false });
        // At home on a recorded turn: that turn is the one checked, no view is.
        const onTurn = pickScope(own, "turn");
        expect(menu(onTurn, 1).turns[0]!.on).toBe(true);
        expect(menu(onTurn, 1).views.some((v) => v.on)).toBe(false);
        // Another worktree from the menu: its branch, and the turns its answer lists (those that worked there), by
        // their number in the session; none from a server that lists none.
        const there = pickWorktree(onTurn, TMP);
        expect(menu(there).views.find((v) => v.on)?.scope).toBe("branch");
        expect(viewMenu({ place: there, repo: true, busy: false }).turns).toEqual([]);
        const second = { place: { ...there, scope: "turn" as const }, turnId: 7, repo: true, turns: [{ id: 7, prompt: "There", startedAt: 3, endedAt: 4, n: 2 }], busy: false };
        expect(viewMenu(second).turns.map((t) => [t.label, t.on])).toEqual([["Turn 2", true]]);
        expect(viewLabel("turn", 7, second.turns)).toBe("Turn 2");
        expect(pickScope(there, "turn")).toBe(there);
        expect(menu(there).views.map((v) => v.scope)).toEqual(["uncommitted", "branch"]);
        // Back to This session: the turn it was on.
        const home = pickWorktree(pickScope(there, "uncommitted"), undefined);
        expect(home).toEqual({ scope: "turn", base: "origin/main" });
        expect(menu(home, 1).turns[0]!.on).toBe(true);
    });

    test("follows the session: into the worktree it works in, on what it changed there; back home when it leaves that one, not from one the user picked", () => {
        const there = followAgent(own, TMP, undefined);
        expect(there).toEqual({ worktree: TMP, scope: "session", base: undefined, own: { scope: "last-turn", base: "origin/main" } });
        // Already there (the reader opened on it): unchanged, whatever view the user moved to; This session can be picked again.
        const uncommitted = pickScope(there, "uncommitted");
        expect(followAgent(uncommitted, TMP, undefined)).toBe(uncommitted);
        expect(pickScope(uncommitted, "session")).toEqual(there);
        // Moving on to another: that one.
        expect(followAgent(there, NESTED, TMP).worktree).toBe(NESTED);
        // Leaving it: home, with the session's own view.
        expect(followAgent(there, undefined, TMP)).toEqual({ scope: "last-turn", base: "origin/main" });
        // The user looks at another worktree than the one the session left: it stays.
        const picked = pickWorktree(own, NESTED);
        expect(followAgent(picked, undefined, TMP)).toBe(picked);
        expect(followAgent(own, undefined, undefined)).toBe(own);
    });

    test("what's counted where the session works: what it changed there, nothing until it changes something; its branch only in a worktree it made that no turn recorded; the reader follows that", async () => {
        const { workView } = await import("../gui/src/lib/working-in");
        const a = { path: TMP, branch: "feat/web" };
        // The agent moved into a worktree the session changed nothing in (one already there, another session's): not that
        // branch's earlier work, nor what a pull brought in there.
        expect(workView({ workingIn: a } as Parameters<typeof workView>[0])).toBe("session");
        expect(workView({ workingIn: a, workedIn: a } as Parameters<typeof workView>[0])).toBe("session");
        // Back in its own folder, its latest changes still in the worktree.
        expect(workView({ workedIn: a })).toBe("session");
        // A worktree it made on a branch of its own, with no turn's record of its work there (WorkingIn.owned): that branch.
        expect(workView({ workingIn: a, workedIn: { ...a, owned: true } } as Parameters<typeof workView>[0])).toBe("branch");
        const moved = followAgent(own, TMP, undefined, "branch");
        expect(moved.scope).toBe("branch");
        // A turn records its changes there: the reader moves from the branch to them, and back if they go (a rewind).
        expect(followAgent(moved, TMP, TMP, "session").scope).toBe("session");
        expect(followAgent({ ...moved, scope: "session" }, TMP, TMP, "branch").scope).toBe("branch");
        // A view the user picked there stays.
        expect(followAgent(pickScope(moved, "uncommitted"), TMP, TMP, "session").scope).toBe("uncommitted");
    });

    test("the header puts the session where its latest changes are, else where the agent works", () => {
        const a = { path: TMP, branch: "feat/web" }, b = { path: NESTED, branch: "feat/api" };
        expect(whereWorks({})).toBeUndefined();
        expect(whereWorks({ workedIn: a })).toBe(a);
        expect(whereWorks({ workingIn: a, workedIn: a })).toBe(a);
        // Moved to another worktree (where the server sends no workedIn till the session changes something there).
        expect(whereWorks({ workingIn: b })).toBe(b);
    });

    test("the header's name for where the agent works: its branch, else its commit", () => {
        expect(workingBranch({ path: TMP, branch: "worktree-ui-fixes" })).toBe("worktree-ui-fixes");
        expect(workingBranch({ path: TMP, head: "0123456789abcdef" })).toBe("Detached · 0123456");
        expect(workingBranch({ path: TMP })).toBe("Worktree");
    });

    test("the session's own actions wait for the session's own answer: back from another worktree, its diff stays on screen until the session's comes", () => {
        // Just switched back: the other worktree's answer is still the one shown.
        expect(ownOnScreen(undefined, "uncommitted", { worktree: TMP })).toBe(false);
        expect(ownOnScreen(undefined, "branch", { worktree: TMP })).toBe(false);
        // The session's answer arrived (or none has yet, so there's nothing on screen to act on).
        expect(ownOnScreen(undefined, "uncommitted", {})).toBe(true);
        expect(ownOnScreen(undefined, "uncommitted", undefined)).toBe(true);
        // Another worktree chosen: never, even while the session's last answer is still shown.
        expect(ownOnScreen(TMP, "branch", {})).toBe(false);
        // Cavvy edits come from the session's own record, not git's answer.
        expect(ownOnScreen(undefined, "cavvy", { worktree: TMP })).toBe(true);
    });
});

test("switching back from another worktree, its diff isn't taken for the session's while the session's loads", async () => {
    // Solid's server build doesn't run effects: browser conditions, in a child (as gui-changes-reconnect does).
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", fileURLToPath(new URL("./fixtures/gui-review-worktree-answer.ts", import.meta.url))], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
});
