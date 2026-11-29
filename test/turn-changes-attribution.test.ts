// What a turn's changes card lists is what this session's agent did, not what changed near it meanwhile. The turns
// here run on a stand-in agent CLI that sends its tool calls as Claude Code's backend does (no Tool attached), while
// "another session" writes in the same places.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import type { AssistantMessage } from "../src/providers/types";
import type { BackendTurn } from "../src/backends/types";
import type { AgentEvent } from "../src/agent/agent";

const iso = isolate();
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { gitArgv, gitEnv } = await import("../src/util/git");
const dirs: string[] = [];
afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    iso.cleanup();
});

const IDENTITY = ["-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Cavvy Test", "-c", "user.email=test@example.invalid"];
function git(cwd: string, args: string[]): string {
    const env = gitEnv();
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    const r = Bun.spawnSync(gitArgv([...IDENTITY, ...args]), { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString();
}
function write(dir: string, path: string, body: string) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
}

const answer = (): AssistantMessage => ({ role: "assistant", provider: "test", model: "test", content: [{ type: "text", text: "done" }], stopReason: "end_turn" });
let ids = 0;
const call = (name: string, input: Record<string, unknown>): AgentEvent => ({ type: "tool_start", call: { type: "tool_call", id: `t${ids++}`, name, input }, title: name });

/**
 * A repository on main, with a worktree on a branch another session has been working on for a while (commits and
 * files of its own), and an agent whose CLI turn runs `work`.
 */
function setup(work: (turn: BackendTurn, wt: string) => void | Promise<void>, before?: (wt: string) => void) {
    const cwd = realpathSync(tempDir("cavvy-turn-attr-"));
    dirs.push(cwd);
    git(cwd, ["init", "-q", "-b", "main"]);
    write(cwd, "a.txt", "one\ntwo\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Initial commit"]);
    const wt = join(cwd, ".claude", "worktrees", "feat");
    git(cwd, ["worktree", "add", "-q", "-b", "feat/browser", wt]);
    for (let i = 0; i < 3; i++) {
        write(wt, `theirs-${i}.txt`, `their work ${i}\n`);
        git(wt, ["add", "-A"]);
        git(wt, ["commit", "-q", "-m", `Their work ${i}`]);
    }
    if (before) {
        before(wt);
        // File times are coarse: what's written before the turn is stamped before it.
        Bun.sleepSync(20);
    }
    const backend = {
        agentBackend: true as const,
        setMode() {},
        listModels: async () => [],
        stream: async () => answer(),
        compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
        runTurn: async (turn: BackendTurn) => {
            await work(turn, wt);
            return { reason: "done" as const, text: "done", actions: [] };
        },
    };
    const session = Session.create(cwd, { system: "test" });
    const settings = { autoCompact: false, delegation: false };
    const agent = new Agent({
        session,
        client: backend,
        model: { provider: "test", id: "test" },
        settings: () => settings,
        checker: new PermissionChecker(() => settings, cwd),
        tools: [],
        mode: { get: () => "bypassPermissions", set() {} },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() },
        trusted: () => true,
        host: { emit() {}, ui: {}, drainQueued: () => [] },
    });
    const run = async () => {
        await agent.run([{ type: "text", text: "go" }], { signal: new AbortController().signal });
        await agent.turnSnapshots!.settled();
        return agent.turnSnapshots!.changes({ scope: "last-turn" });
    };
    return { cwd, wt, agent, session, run };
}

test("a worktree the agent only read in, while another session works there, isn't listed", async () => {
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit(call("Read", { file_path: join(wt, "theirs-0.txt") }));
        turn.sink.emit(call("Grep", { pattern: "work", path: wt }));
        turn.sink.emit(call("Bash", { command: `git -C ${wt} log --oneline -3`, description: "Their commits" }));
        // The other session, at work there meanwhile.
        write(wt, "theirs-0.txt", "their work, edited\n");
        write(wt, "theirs-new.txt", "theirs\n");
    });
    const info = await run();
    expect(info.places ?? []).toEqual([]);
    session.release();
});

test("a worktree the agent's CLI only moved into, running a read-only command there, isn't listed", async () => {
    const { session, run } = setup(async (turn, wt) => {
        // As Claude Code says where it works as its turn starts.
        turn.sink.emit({ type: "cwd", cwd: wt });
        turn.sink.emit(call("Bash", { command: "git status", description: "Status" }));
        write(wt, "theirs-new.txt", "theirs\n");
    });
    const info = await run();
    expect(info.places ?? []).toEqual([]);
    session.release();
});

test("a worktree the agent edited lists what this turn changed there, not its whole branch", async () => {
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit(call("Edit", { file_path: join(wt, "ours.txt"), old_string: "", new_string: "ours\n" }));
        write(wt, "ours.txt", "ours\n");
    });
    const info = await run();
    expect(info.places?.map((p) => ({ files: p.files, commits: p.commits, top: p.top?.map((f) => f.path) }))).toEqual([{ files: 1, commits: undefined, top: ["ours.txt"] }]);
    session.release();
});

test("where the agent only edited, another session's commits and files there meanwhile aren't counted", async () => {
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit(call("Edit", { file_path: join(wt, "theirs-1.txt"), old_string: "their", new_string: "our" }));
        write(wt, "theirs-1.txt", "our work 1\n");
        // The other session commits a file of its own, and leaves another.
        write(wt, "theirs-3.txt", "theirs\n");
        git(wt, ["add", "theirs-3.txt"]);
        git(wt, ["commit", "-q", "-m", "Their work 3"]);
        write(wt, "theirs-new.txt", "theirs\n");
    });
    const info = await run();
    expect(info.places?.map((p) => ({ files: p.files, commits: p.commits, top: p.top?.map((f) => [f.path, f.added, f.removed]), paths: p.paths }))).toEqual([{ files: 1, commits: undefined, top: [["theirs-1.txt", 1, 1]], paths: ["theirs-1.txt"] }]);
    session.release();
});

test("where the agent ran a command, what it committed counts, and a file left dirty before the turn doesn't", async () => {
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit({ type: "cwd", cwd: wt });
        turn.sink.emit(call("Bash", { command: "./scripts/generate && git commit -am 'Generate'", description: "Generate" }));
        write(wt, "theirs-0.txt", "generated\n");
        git(wt, ["commit", "-q", "-am", "Generate"]);
        write(wt, "made.txt", "made\n");
    }, (wt) => write(wt, "dirty-before.txt", "left from before\n"));
    const info = await run();
    expect(info.places?.map((p) => ({ files: p.files, commits: p.commits, top: p.top?.map((f) => f.path).sort() }))).toEqual([{ files: 2, commits: 1, top: ["made.txt", "theirs-0.txt"] }]);
    session.release();
});

test("a worktree a sub-agent made and worked in during the turn is listed as its whole branch", async () => {
    const { session, run, cwd } = setup(async (turn) => {
        const own = join(cwd, ".claude", "worktrees", "helper");
        git(cwd, ["worktree", "add", "-q", "-b", "agent/helper", own]);
        turn.sink.emit({ type: "subagent", parentId: "t-task", label: "helper", event: { type: "cwd", cwd: own } });
        write(own, "helped.txt", "helped\n");
        git(own, ["add", "-A"]);
        git(own, ["commit", "-q", "-m", "Help"]);
    });
    const info = await run();
    expect(info.places?.map((p) => ({ branch: p.branch, base: p.base, files: p.files, commits: p.commits }))).toEqual([{ branch: "agent/helper", base: "main", files: 1, commits: 1 }]);
    session.release();
});
