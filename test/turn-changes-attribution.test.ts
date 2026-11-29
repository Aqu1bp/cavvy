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
function setup(work: (turn: BackendTurn, wt: string) => void | Promise<void>, before?: (wt: string) => void, othersWorkingIn?: (folders: string[], since: number) => Map<string, { who: { sessionId: string; label: string }[]; files: string[] }>) {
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
        host: { emit() {}, ui: {}, drainQueued: () => [], ...(othersWorkingIn ? { othersWorkingIn } : {}) },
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

test("a worktree a sub-agent made and worked in during the turn: what it did there since it was made", async () => {
    const { session, run, cwd } = setup(async (turn) => {
        const own = join(cwd, ".claude", "worktrees", "helper");
        git(cwd, ["worktree", "add", "-q", "-b", "agent/helper", own]);
        turn.sink.emit({ type: "subagent", parentId: "t-task", label: "helper", event: { type: "cwd", cwd: own } });
        // A command in its own folder, naming no path.
        turn.sink.emit({ type: "subagent", parentId: "t-task", label: "helper", event: call("Bash", { command: "bun run generate && git commit -am Help" }) });
        write(own, "helped.txt", "helped\n");
        git(own, ["add", "-A"]);
        git(own, ["commit", "-q", "-m", "Help"]);
    });
    const info = await run();
    expect(info.places?.map((p) => ({ branch: p.branch, files: p.files, commits: p.commits, top: p.top?.map((f) => f.path) }))).toEqual([{ branch: "agent/helper", files: 1, commits: 1, top: ["helped.txt"] }]);
    session.release();
});

test("a worktree another session made during the turn, which the turn only moved into, isn't its place", async () => {
    const { session, run, cwd } = setup(async (turn) => {
        const theirs = join(cwd, ".claude", "worktrees", "theirs");
        git(cwd, ["worktree", "add", "-q", "-b", "agent/theirs", theirs]);
        write(theirs, "their-work.txt", "theirs\n");
        git(theirs, ["add", "-A"]);
        git(theirs, ["commit", "-q", "-m", "Their work"]);
        turn.sink.emit({ type: "cwd", cwd: theirs });
        turn.sink.emit(call("Read", { file_path: join(theirs, "their-work.txt") }));
    });
    const info = await run();
    expect(info.places ?? []).toEqual([]);
    session.release();
});

test("where the agent ran a command while another session worked there, the place says who: some of its files may be theirs", async () => {
    const asked: [string[], number][] = [];
    const others = (folders: string[], since: number) => {
        asked.push([folders, since]);
        return new Map(folders.map((f) => [f, { who: [{ sessionId: "s2", label: "Port the home screen" }], files: [] }]));
    };
    const started = Date.now();
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit({ type: "cwd", cwd: wt });
        turn.sink.emit(call("Bash", { command: "bun run generate", description: "Generate" }));
        write(wt, "generated.txt", "ours\n");
        write(wt, "theirs-new.txt", "theirs\n");
    }, undefined, others);
    const info = await run();
    expect(info.places?.map((p) => [p.files, p.others])).toEqual([[2, [{ sessionId: "s2", label: "Port the home screen" }]]]);
    // Asked of that worktree once (besides the session's own folder), from when the turn began.
    const ofPlaces = asked.filter(([folders]) => folders.includes(info.places![0]!.path));
    expect(ofPlaces).toEqual([[[info.places![0]!.path], ofPlaces[0]![1]]]);
    expect(ofPlaces[0]![1]).toBeGreaterThanOrEqual(started);
    session.release();
});

test("where the agent only edited, its files are its own: the place isn't marked, whoever else worked there", async () => {
    let asked = 0;
    const others = (folders: string[]) => (folders.some((f) => f.includes(".claude")) && asked++, new Map(folders.map((f) => [f, { who: [{ sessionId: "s2", label: "Port the home screen" }], files: [] }])));
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit(call("Edit", { file_path: join(wt, "ours.txt"), old_string: "", new_string: "ours\n" }));
        write(wt, "ours.txt", "ours\n");
        write(wt, "theirs-new.txt", "theirs\n");
    }, undefined, others);
    const info = await run();
    expect(info.places?.map((p) => [p.files, p.others])).toEqual([[1, undefined]]);
    expect(asked).toBe(0);
    session.release();
});

test("in the session's own folder, who else in this app worked there while the turn ran is recorded with its changes", async () => {
    const asked: string[][] = [];
    let cwdSeen = "";
    const others = (folders: string[]) => {
        asked.push(folders);
        return new Map(folders.filter((f) => f === cwdSeen).map((f) => [f, { who: [{ sessionId: "s2", label: "Fix the docs" }], files: [] }]));
    };
    const { session, run, cwd, agent } = setup(async (turn) => {
        turn.sink.emit(call("Bash", { command: "bun run generate", description: "Generate" }));
        write(cwd, "generated.txt", "ours\n");
        write(cwd, "theirs.txt", "theirs\n");
    }, undefined, others);
    cwdSeen = agent.turnSnapshots!.cwd;
    const info = await run();
    expect(info.files.map((f) => f.path).sort()).toEqual(["generated.txt", "theirs.txt"]);
    expect(info.others).toEqual([{ sessionId: "s2", label: "Fix the docs" }]);
    // Reopened, the session shows the same.
    const { TurnSnapshots } = await import("../src/agent/turn-snapshots");
    const again = new TurnSnapshots(agent.turnSnapshots!.dir, cwd);
    expect((await again.changes({ scope: "last-turn" })).others).toEqual([{ sessionId: "s2", label: "Fix the docs" }]);
    session.release();
});

test("in the session's own folder, a turn that only edited, listing only what it edited, isn't marked: those files are its own", async () => {
    let cwdSeen = "";
    const others = (folders: string[]) => new Map(folders.filter((f) => f === cwdSeen).map((f) => [f, { who: [{ sessionId: "s2", label: "Fix the docs" }], files: [] }]));
    const { session, run, cwd, agent } = setup(async (turn) => {
        turn.sink.emit(call("Edit", { file_path: join(cwd, "a.txt"), old_string: "two", new_string: "three" }));
        write(cwd, "a.txt", "one\nthree\n");
    }, undefined, others);
    cwdSeen = agent.turnSnapshots!.cwd;
    const info = await run();
    expect(info.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(info.others).toBeUndefined();
    session.release();
});

test("in the session's own folder, a turn that only edited is marked when its list has a file it didn't edit", async () => {
    let cwdSeen = "";
    const others = (folders: string[]) => new Map(folders.filter((f) => f === cwdSeen).map((f) => [f, { who: [{ sessionId: "s2", label: "Fix the docs" }], files: [] }]));
    const { session, run, cwd, agent } = setup(async (turn) => {
        turn.sink.emit(call("Edit", { file_path: join(cwd, "a.txt"), old_string: "two", new_string: "three" }));
        write(cwd, "a.txt", "one\nthree\n");
        write(cwd, "theirs.txt", "theirs\n");
    }, undefined, others);
    cwdSeen = agent.turnSnapshots!.cwd;
    const info = await run();
    expect(info.files.map((f) => f.path).sort()).toEqual(["a.txt", "theirs.txt"]);
    expect(info.others).toEqual([{ sessionId: "s2", label: "Fix the docs" }]);
    session.release();
});

test("an edit of several files at once (Codex's) counts every one of them", async () => {
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit({ ...call("Edit", { file_path: join(wt, "a.txt") }), files: [join(wt, "a.txt"), join(wt, "b.txt")] } as AgentEvent);
        write(wt, "a.txt", "one\nchanged\n");
        write(wt, "b.txt", "new\n");
        write(wt, "theirs-new.txt", "theirs\n");
    });
    const info = await run();
    expect(info.places?.map((p) => p.top?.map((f) => f.path).sort())).toEqual([["a.txt", "b.txt"]]);
    session.release();
});

test("an edit it named that didn't change the file doesn't claim a file left dirty before the turn", async () => {
    const { session, run } = setup(async (turn, wt) => {
        // Named, but it failed: the file stays as it was before the turn.
        turn.sink.emit(call("Edit", { file_path: join(wt, "dirty-before.txt"), old_string: "x", new_string: "y" }));
        turn.sink.emit(call("Edit", { file_path: join(wt, "ours.txt"), old_string: "", new_string: "ours\n" }));
        write(wt, "ours.txt", "ours\n");
    }, (wt) => write(wt, "dirty-before.txt", "left from before\n"));
    const info = await run();
    expect(info.places?.map((p) => p.paths)).toEqual([["ours.txt"]]);
    session.release();
});

test("launching a sub-agent where the CLI works isn't a write there: a read-only child leaves the worktree off", async () => {
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit({ type: "cwd", cwd: wt });
        turn.sink.emit(call("Task", { description: "Look around", prompt: "Read things", subagent_type: "Explore" }));
        turn.sink.emit({ type: "subagent", parentId: "t-task", label: "Look around", event: call("Read", { file_path: join(wt, "theirs-0.txt") }) });
        write(wt, "theirs-new.txt", "theirs\n");
    });
    const info = await run();
    expect(info.places ?? []).toEqual([]);
    session.release();
});

test("files another session's edits wrote while the turn ran are theirs: off its list, in a worktree and in its own folder", async () => {
    let cwdSeen = "";
    let wtSeen = "";
    const others = (folders: string[]) => new Map(folders.map((f) => [f, { who: [], files: f === cwdSeen ? [join(f, "their-doc.txt")] : f === wtSeen ? [join(f, "theirs-0.txt")] : [] }]));
    const { session, run, cwd, wt, agent } = setup(async (turn, w) => {
        // A command here and in the worktree: what it wrote can't be told by itself.
        turn.sink.emit(call("Bash", { command: `bun run generate && cd ${w} && bun run generate` }));
        write(cwd, "generated.txt", "ours\n");
        write(w, "generated.txt", "ours\n");
        // Another session's edits meanwhile.
        write(cwd, "their-doc.txt", "theirs\n");
        write(w, "theirs-0.txt", "their edit\n");
    }, undefined, others);
    cwdSeen = agent.turnSnapshots!.cwd;
    wtSeen = wt;
    const info = await run();
    expect(info.files.map((f) => f.path)).toEqual(["generated.txt"]);
    expect(info.others).toBeUndefined();
    expect(info.places?.map((p) => [p.top?.map((f) => f.path), p.others])).toEqual([[["generated.txt"], undefined]]);
    session.release();
});

test("a worktree where all that changed was another session's edits isn't the turn's place", async () => {
    let wtSeen = "";
    const others = (folders: string[]) => new Map(folders.map((f) => [f, { who: [], files: f === wtSeen ? [join(f, "theirs-0.txt")] : [] }]));
    const { session, run, wt } = setup(async (turn, w) => {
        turn.sink.emit(call("Bash", { command: `cd ${w} && git fetch -q` }));
        write(w, "theirs-0.txt", "their edit\n");
    }, undefined, others);
    wtSeen = wt;
    const info = await run();
    expect(info.places ?? []).toEqual([]);
    session.release();
});

test("moving into a worktree (EnterWorktree) isn't writing there: another session's changes there stay off the card", async () => {
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit(call("EnterWorktree", { path: wt }));
        write(wt, "theirs-new.txt", "theirs\n");
    });
    const info = await run();
    expect(info.places ?? []).toEqual([]);
    session.release();
});

test("a file both this turn and another session edited, where this turn also ran a command, stays on its card", async () => {
    let wtSeen = "";
    const others = (folders: string[]) => new Map(folders.map((f) => [f, { who: [], files: f === wtSeen ? [join(f, "shared.txt")] : [] }]));
    const { session, run, wt } = setup(async (turn, w) => {
        turn.sink.emit(call("Edit", { file_path: join(w, "shared.txt"), old_string: "", new_string: "ours\n" }));
        turn.sink.emit(call("Bash", { command: `cd ${w} && bun run fmt` }));
        write(w, "shared.txt", "ours\n");
    }, undefined, others);
    wtSeen = wt;
    const info = await run();
    expect(info.places?.map((p) => p.top?.map((f) => f.path))).toEqual([["shared.txt"]]);
    session.release();
});

test("a Claude Code sub-agent's command that names no path counts where the agent works", async () => {
    const { session, run } = setup(async (turn, wt) => {
        turn.sink.emit({ type: "cwd", cwd: wt });
        // No cwd of its own said: it works where the agent does.
        turn.sink.emit({ type: "subagent", parentId: "t-sub", label: "helper", event: call("Bash", { command: "bun run generate" }) });
        write(wt, "generated.txt", "made\n");
    });
    const info = await run();
    expect(info.places?.map((p) => p.top?.map((f) => f.path))).toEqual([["generated.txt"]]);
    session.release();
});

test("a command shown as `cd <folder> && …` (Codex's, run elsewhere) counts there, not where the agent works too", async () => {
    const { session, run, cwd } = setup(async (turn, wt) => {
        turn.sink.emit({ type: "cwd", cwd: wt });
        turn.sink.emit(call("Bash", { command: `cd ${cwd} && bun run generate` }));
        // Another session at work in the worktree meanwhile.
        write(wt, "theirs-new.txt", "theirs\n");
    });
    const info = await run();
    expect(info.places ?? []).toEqual([]);
    session.release();
});

test("`cd .. && …` moves once: the rest of the command is read from where it moved to", async () => {
    const { writesOf } = await import("../src/agent/agent");
    const w = writesOf({ name: "Bash", input: { command: "cd .. && bun run generate" } }, "/w/repo/.claude/worktrees/home/src");
    expect(w.named).toEqual(["/w/repo/.claude/worktrees/home"]);
});
