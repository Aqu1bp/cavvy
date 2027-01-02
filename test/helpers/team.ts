// A team with a scripted model, for tests: real sessions, worktrees, checks and merges (src/server/orchestrator.ts).
// Call after isolate(): it loads the app.

import { mkdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkView } from "../../src/server/protocol";
import { startScriptedModel, type Asked, type Say } from "./scripted-model";

export const bash = (command: string): Say => ({ tools: [{ name: "Bash", input: { command } }] });
export const call = (name: string, input: Record<string, unknown> = {}): Say => ({ tools: [{ name, input }] });
export const roleOf = (a: Asked) => (a.system.includes("# Leading this work") ? "lead" : a.system.includes("# Your task in a larger work") ? "worker" : a.system.includes("# Checking someone else's work") ? "checker" : "other");
/** How often it has called a tool so far. */
export const used = (a: Asked, tool: string) => a.messages.flatMap((m) => m.tool_calls ?? []).filter((c) => c.function.name === tool).length;
export const FINISH = { summary: "Both files are there.", left_for_user: ["Pick a licence"], pull_request: { title: "feat: two files", body: "Adds one.txt and two.txt." } };
export const commit = (file: string, text = file) => bash(`echo ${text} > ${file} && git add -A && git commit -qm "add ${file}"`);
export const TWO = [{ title: "one.txt", brief: "Write one.txt", done_when: "one.txt is there" }, { title: "two.txt", brief: "Write two.txt", done_when: "two.txt is there", needs: ["1"] }];

type Over = Partial<Record<"lead" | "worker" | "checker", (a: Asked) => Say | undefined>>;
/** Two tasks, the second needing the first, each worker writing the file its title names. `over` answers first. */
export function plain(a: Asked, over: Over = {}): Say {
    const role = roleOf(a);
    // Auto's reviewer (classifier.ts), which allows everything here.
    if (role === "other") return { text: a.text.includes("<action") ? "allow" : "ok" };
    const own = over[role]?.(a);
    if (own) return own;
    if (role === "lead") {
        if (!used(a, "PlanTasks")) return call("PlanTasks", { tasks: TWO });
        if (a.last.includes("Every task is in")) return call("FinishWork", FINISH);
        return { text: a.last.includes("the work is done") ? "Both files are in." : "Waiting for the team." };
    }
    if (role === "worker") {
        const file = a.text.match(/# Task: (\S+)/)![1]!;
        if (!used(a, "Bash")) return commit(file);
        return used(a, "FinishTask") ? { text: "Done." } : call("FinishTask", { report: `Wrote ${file}.` });
    }
    return used(a, "GiveVerdict") ? { text: "Said." } : call("GiveVerdict", { pass: true, findings: "It's all there." });
}

export async function until(what: string, fn: () => boolean, ms = 20_000) {
    const end = Date.now() + ms;
    while (!fn()) {
        if (Date.now() > end) throw new Error(`timed out: ${what}`);
        await Bun.sleep(20);
    }
}

export async function teamKit(home: string, permissions: Record<string, unknown> = {}) {
    const { Engine } = await import("../../src/server/engine");
    const { trustUntilExit } = await import("../../src/config/trust");
    const { gitArgv, gitEnv } = await import("../../src/util/git");
    const { orchestrateTiming } = await import("../../src/agent/orchestrate");
    // As many at once wherever it runs: what overlaps doesn't depend on the machine.
    orchestrateTiming.atOnce = 4;
    type E = InstanceType<typeof Engine>;
    const kit = { script: ((a) => plain(a)) as (a: Asked) => Say | Promise<Say> };
    const model = startScriptedModel((a) => kit.script(a));
    writeFileSync(join(home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: model.url, requiresKey: false }] }));
    writeFileSync(join(home, "settings.json"), JSON.stringify({ model: "mock:scripted", smallModel: "mock:small", permissions: { allowBypass: true, ...permissions } }));
    const folders = join(realpathSync(tmpdir()), `cavvy-team-${Math.random().toString(36).slice(2)}`);
    mkdirSync(folders, { recursive: true });

    const git = (cwd: string, ...args: string[]): string => {
        const r = Bun.spawnSync(gitArgv(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args]), { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
        return r.stdout.toString().trim();
    };
    const repo = (name: string) => {
        const main = join(folders, name);
        mkdirSync(main, { recursive: true });
        git(main, "init", "-b", "main");
        git(main, "config", "user.name", "Cavvy Test");
        git(main, "config", "user.email", "test@example.invalid");
        writeFileSync(join(main, "readme.txt"), "hello\n");
        git(main, "add", "-A");
        git(main, "commit", "-m", "Initial commit");
        trustUntilExit(main);
        return main;
    };
    const open = async () => {
        /** What the engine says failed with nobody shown it. */
        const problems: string[] = [];
        const engine = new Engine({ log: () => {}, problem: (p: { message: string; stack?: string }) => void problems.push(`${p.message}\n${p.stack ?? ""}`) } as never);
        await engine.start();
        const events: any[] = [];
        const client = { subs: new Set<string>(), watching: true, send: (e: any) => void events.push(e) } as never;
        engine.clients.add(client);
        const ask = (method: string, params: Record<string, unknown>) => engine.handle(client, method as never, params) as Promise<any>;
        const view = (id: string): WorkView => (engine as any).orchestrator.view(id);
        /** The work is over and its lead has had its last word. What everyone last said, when that doesn't come. */
        const ends = (id: string) =>
            until("the end", () => Boolean(view(id)?.endTurn)).catch((e) => {
                const said = [...engine.runtimes.values()].map((rt: any) => `${rt.title}: ${rt.status}, ${JSON.stringify(rt.session.messages.at(-1))?.slice(0, 400)} ${rt.view.turns.at(-1)?.blocks.filter((b: any) => b.t === "notice").map((b: any) => b.text)}`);
                throw new Error(`${e.message}\n${JSON.stringify(view(id), null, 1)}\n${said.join("\n")}\n${problems.join("\n")}`);
            });
        return { engine: engine as E, events, problems, ask, view, ends, notified: () => events.filter((e) => e.type === "notify").map((e) => [e.sessionId, e.kind, e.body]) };
    };
    const start = async (main: string, mode = "bypassPermissions") => {
        const app = await open();
        const { id } = await app.ask("orchestrate.start", { cwd: main, text: "Write one.txt and two.txt", mode });
        return { ...app, id: id as string, main };
    };
    return Object.assign(kit, {
        git, repo, open, start,
        cleanup: () => {
            model.stop();
            rmSync(folders, { recursive: true, force: true });
        },
    });
}
