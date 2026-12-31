// Cavvy's own tools in Antigravity: its mode decides on them, as Claude Code's and Codex's do (test/cli-decides.test.ts).
// It asks about each one that acts, in Auto too, and Cavvy shows its card for the tool; the others go unasked. And the
// instructions of those tools reach it with a session's first prompt. With a stand-in `agy` (test/fixtures/fake-agy.ts).

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeLog } from "./helpers/fake-env";
import { isolate, tempDir } from "./helpers/isolate";
import type { Github } from "../src/server/github/api";

const iso = isolate();
mkdirSync(iso.home, { recursive: true });
const { startMockLlm } = await import("../scripts/mock-llm");
const mock = startMockLlm({ delayMs: 0 });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
const { Engine } = await import("../src/server/engine");
const { githubToolDeps } = await import("../src/tools/github-tools");
const { saveAgentConfig } = await import("../src/providers/registry");
const { clientFor, forgetClient } = await import("../src/providers/models");

const bin = tempDir("agy-decides-bin-");
const path = join(bin, "agy");
writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${join(import.meta.dir, "fixtures", "fake-agy.ts")}" "$@"\n`);
chmodSync(path, 0o755);
const LOG = join(bin, "log.jsonl");
const realDeps = { ...githubToolDeps };
let did: string[] = [];
let head = "";
const client = { subs: new Set<string>(), send() {} } as never;

afterAll(() => {
    Object.assign(githubToolDeps, realDeps);
    for (const k of ["FAKE_LOG", "FAKE_AGY_PLANS"]) delete process.env[k];
    mock.stop();
    rmSync(bin, { recursive: true, force: true });
    iso.cleanup();
});
beforeEach(() => {
    did = [];
    head = "a".repeat(40);
    rmSync(LOG, { force: true });
    Object.assign(process.env, { FAKE_LOG: LOG, FAKE_AGY_PLANS: tempDir("agy-decides-plans-") });
    saveAgentConfig("antigravity", { path });
    forgetClient("antigravity");
    saveAgentConfig("opencode", { path });
    forgetClient("opencode");
    const pull = (number: number) => ({
        viewer: { login: "me" },
        repository: {
            nameWithOwner: "example/project", viewerPermission: "WRITE", squashMergeAllowed: true, viewerDefaultMergeMethod: "SQUASH", defaultBranchRef: { name: "main" }, deleteBranchOnMerge: false, owner: { login: "example" },
            issueOrPullRequest: { __typename: "PullRequest", id: "PR_1", headRefOid: head, baseRefName: "main" },
            pullRequest: { id: "PR_1", number, title: "Retry uploads", state: "OPEN", isDraft: false, headRefName: "retry", baseRefName: "main", headRefOid: head, baseRefOid: "b".repeat(40), additions: 1, deletions: 0, changedFiles: 1, commits: { totalCount: 1 }, isCrossRepository: false, mergeable: "MERGEABLE" },
        },
    });
    githubToolDeps.open = async () =>
        ({
            cwd: "/repo", repo: "example/project", owner: "example", name: "project",
            run: async () => ({ out: "", err: "", code: 0 }),
            query: (async (_q: string, vars: any = {}) => pull(vars.number)) as Github["query"],
            rest: (async (method: string, p: string) => (did.push(`${method} ${p}`), {})) as Github["rest"],
        }) as Github;
    githubToolDeps.trusted = () => true;
    githubToolDeps.current = async () => "https://github.com/example/project/pull/7";
});
afterEach(() => void delete process.env.FAKE_AGY_CLEARS);

const MERGE = 'call merge_pull_request {"pr":7}';
const MERGED = ["PUT pulls/7/merge"];
const prompts = () => fakeLog(LOG).flatMap((l: any) => (l.received?.method === "session/prompt" ? [l.received.params.prompt[0].text as string] : []));
const results = () => fakeLog(LOG).flatMap((l: any) => (l.mcpResult ? [l.mcpResult] : []));

async function until(pred: () => boolean) {
    for (let i = 0; i < 750 && !pred(); i++) await Bun.sleep(20);
    expect(pred()).toBe(true);
}

type Rt = Awaited<ReturnType<InstanceType<typeof Engine>["createSession"]>>;
async function session(mode: string, body: (rt: Rt, send: (text: string, answer?: object) => Promise<any[]>) => Promise<void>, permissions: object = {}, model = "antigravity:gemini-4-neon-low") {
    writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model, smallModel: "mock:mock-haiku", permissions: { allowBypass: true, ...permissions } }));
    const engine = new Engine({ listModels: async () => [] });
    engine.clients.add(client);
    try {
        const rt = await engine.createSession(realpathSync(tempDir("agy-decides-proj-")), { mode: mode as never });
        await rt.ready;
        /** Sends it, answers each card that comes, and gives those. */
        const send = async (text: string, answer: object = { choice: "yes" }) => {
            const seen: any[] = [];
            const n = rt.snapshot().turns.length;
            await rt.send(text);
            await until(() => {
                for (const c of rt.snapshot().state.interactions as any[]) {
                    if (seen.some((s) => s.id === c.id)) continue;
                    seen.push(c);
                    rt.respond(c.id, { kind: "permission", ...answer } as never);
                }
                return rt.snapshot().turns.length > n && rt.idle && !rt.busy;
            });
            return seen;
        };
        await body(rt, send);
    } finally {
        await ((await clientFor("antigravity").catch(() => undefined)) as any)?.shutdown?.();
        await engine.stop();
    }
}

for (const mode of ["default", "acceptEdits", "auto"])
    test(`${mode}: what it asks about is one card, which shows the merge, and a yes does it`, () =>
        session(mode, async (_rt, send) => {
            const seen = await send(MERGE);
            expect(seen).toHaveLength(1);
            expect(JSON.stringify(seen[0])).toContain("example/project#7 into main");
            expect(did).toEqual(MERGED);
        }), 40_000);

test("Auto: what its reviewer clears runs, and nobody is asked", () => {
    process.env.FAKE_AGY_CLEARS = "1";
    return session("auto", async (_rt, send) => {
        expect(await send(MERGE)).toEqual([]);
        expect(did).toEqual(MERGED);
    });
}, 40_000);

test("Bypass: runs, unasked", () =>
    session("bypassPermissions", async (_rt, send) => {
        expect(await send(MERGE)).toEqual([]);
        expect(did).toEqual(MERGED);
    }), 40_000);

test("Always allow: not asked about again", () =>
    session("auto", async (_rt, send) => {
        const [card] = await send('call comment_on_pull_request {"pr":7,"body":"one"}', { choice: "always" });
        expect(card.options.map((o: any) => o.id)).toContain("always");
        expect(await send('call comment_on_pull_request {"pr":7,"body":"two"}')).toEqual([]);
        expect(results()).toHaveLength(2);
    }), 40_000);

test("a no does nothing, and with words it goes on with them", () =>
    session("auto", async (_rt, send) => {
        expect(await send(MERGE, { choice: "no" })).toHaveLength(1);
        expect(prompts()).toHaveLength(1);
        expect(await send(MERGE, { choice: "no", feedback: "wait for the tests" })).toHaveLength(1);
        expect(prompts().at(-1)).toContain("wait for the tests");
        expect(did).toEqual([]);
        expect(results()).toEqual([]);
    }), 40_000);

test("a deny rule refuses it unasked, and Antigravity hears why", () =>
    session("auto", async (_rt, send) => {
        expect(await send(MERGE)).toEqual([]);
        expect(did).toEqual([]);
        expect(prompts().at(-1)).toMatch(/refused that: .*MergePullRequest/s);
    }, { deny: ["MergePullRequest"] }), 40_000);

test("Plan refuses it unasked", () =>
    session("plan", async (_rt, send) => {
        expect(await send(MERGE)).toEqual([]);
        expect(did).toEqual([]);
        expect(prompts().at(-1)).toMatch(/refused that/);
    }), 40_000);

test("Manual: what only reads isn't asked about; a schedule is", () =>
    session("default", async (_rt, send) => {
        expect(await send("call list_sessions {}")).toEqual([]);
        expect(await send("call schedule_list {}")).toEqual([]);
        expect(results().map((r) => r.isError)).toEqual([false, false]);
        expect(await send('call schedule_create {"cron":"0 9 * * *","prompt":"stretch"}', { choice: "no" })).toHaveLength(1);
        expect(results()).toHaveLength(2);
    }), 40_000);

test("an argument the tool doesn't have: the merge is still the one shown", () =>
    session("auto", async (rt) => {
        await rt.send('call merge_pull_request {"pr":7,"description":"as asked"}');
        await until(() => rt.snapshot().state.interactions.length === 1);
        head = "c".repeat(40);
        rt.respond((rt.snapshot().state.interactions as any[])[0].id, { kind: "permission", choice: "yes" } as never);
        await until(() => rt.idle && !rt.busy);
        expect(did).toEqual([]);
        expect(results()[0].text).toContain("New commits");
    }), 40_000);

test("the tools' instructions go with the first prompt, once, and aren't in the chat", () =>
    session("auto", async (rt, send) => {
        await send("hello");
        await send("again");
        const sent = prompts();
        expect(sent[0]).toMatch(/^<system-reminder>\n[\s\S]*merge_pull_request[\s\S]*<\/system-reminder>\n\nhello$/);
        expect(sent[1]).toBe("again");
        expect(JSON.stringify(rt.snapshot().turns)).not.toContain("system-reminder");
    }), 40_000);

test("Auto on OpenCode, which has none: Accept edits, and Auto again on a model that has it", () =>
    session("auto", async (rt) => {
        const mode = () => rt.snapshot().state.mode;
        expect(mode()).toBe("auto");
        await rt.setModel("opencode:opencode/big-pickle");
        expect(mode()).toBe("acceptEdits");
        rt.setMode("auto");
        expect(mode()).toBe("acceptEdits");
        await rt.setModel("mock:mock-opus");
        expect(mode()).toBe("auto");
        // Planning on OpenCode remembers it was in Auto (a plan's new session starts in what was picked before).
        await rt.setModel("opencode:opencode/big-pickle");
        rt.setMode("plan");
        expect(rt.modeBeforePlan).toBe("auto");
        rt.setMode("auto");
        await rt.setModel("mock:mock-opus");
        // One picked there is kept.
        await rt.setModel("opencode:opencode/big-pickle");
        rt.setMode("default");
        await rt.setModel("mock:mock-opus");
        expect(mode()).toBe("default");
    }, {}, "mock:mock-opus"), 40_000);
