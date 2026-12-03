// The server's side of GitHub (src/server/github-rpc.ts, the engine's github.* block, src/github/watch.ts and
// views.ts): requests over a real server's socket, failures with what the window needs (retryAt, url), the watch's
// light poll and its events to the windows showing a pull request, and saved views.
import { afterAll, expect, test, setDefaultTimeout } from "bun:test";
import { mkdirSync, realpathSync, statSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";
setDefaultTimeout(30_000);

const iso = isolate();
const { startServer } = await import("../src/server/server");
const { ghError } = await import("../src/github/gh");
const { PrWatches, prWatchTiming, probeSignature } = await import("../src/github/watch");
const { listViews, saveView, deleteView } = await import("../src/github/views");
const { issueBranch } = await import("../src/server/github-rpc");
const { BUILTIN_VIEWS } = await import("../src/github/types");

const server = await startServer({ token: "github-server-test-token-0123" });
afterAll(async () => {
    await server.stop();
    iso.cleanup();
});

function window() {
    const events: any[] = [];
    const replies = new Map<number, (m: any) => void>();
    let seq = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { protocols: ["cavvy.v1", "auth.github-server-test-token-0123"] } as any);
    ws.onmessage = (m) => {
        const msg = JSON.parse(String(m.data));
        if ("event" in msg) events.push(msg.event);
        else replies.get(msg.id)?.(msg);
    };
    const open = new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("connection failed"));
    });
    const call = async (method: string, params: unknown): Promise<any> => {
        await open;
        const id = ++seq;
        return new Promise((r) => {
            replies.set(id, r);
            ws.send(JSON.stringify({ id, method, params }));
        });
    };
    return { call, events, close: () => ws.close() };
}

const folder = () => {
    const d = join(realpathSync(iso.home), `f-${Math.random().toString(36).slice(2)}`);
    mkdirSync(d);
    return d;
};

/** The engine's GitHub host with a fake GitHubApi in it: the rest (routing, checks, the watch, events) is real. */
async function fakeApi(api: Record<string, (...a: any[]) => any>) {
    const engine = (server.engine as any);
    const host = await engine.github();
    host.api = { ...host.api, ...api };
    host.watches = new PrWatches({ probe: (t: any, n: number) => host.api.probe(t, n), read: (t: any, n: number) => host.api.pr(t, n), seen: () => ({ updatedAt: 0, head: "" }), emit: (c: any, e: any) => (engine.clients.has(c) ? c.send({ type: "github.pr", ...e }) : undefined) });
    return host;
}

test("a failure reaches the window with its code, when to try again, and the page that authorizes", async () => {
    const w = window();
    const cwd = folder();
    await fakeApi({
        pr: async (_t: any, n: number) => {
            if (n === 1) throw ghError("rate_limited", "GitHub's limit is used up for now.", { retryAt: 1_800_000_000_000 });
            if (n === 2) throw ghError("sso", "Authorize this sign-in for acme.", { url: "https://github.com/orgs/acme/sso" });
            return { number: n };
        },
    });
    const limited = await w.call("github.pr", { cwd, repo: "octo/sandbox", number: 1 });
    expect(limited.error).toMatchObject({ message: "GitHub's limit is used up for now.", code: "rate_limited", retryAt: 1_800_000_000_000 });
    const sso = await w.call("github.pr", { cwd, repo: "octo/sandbox", number: 2 });
    expect(sso.error).toMatchObject({ code: "sso", url: "https://github.com/orgs/acme/sso" });
    expect((await w.call("github.pr", { cwd, repo: "octo/sandbox", number: 3 })).result).toEqual({ number: 3 });
    // What's asked is checked before anything runs.
    for (const bad of [{ cwd, repo: "not a repo", number: 1 }, { cwd, repo: "octo/sandbox", number: 0 }, { cwd: join(cwd, "missing"), repo: "octo/sandbox", number: 1 }]) {
        const r = await w.call("github.pr", bad);
        expect(["invalid", "not_found"]).toContain(r.error.code);
    }
    const range = await w.call("github.prDiff", { cwd, repo: "octo/sandbox", number: 1, head: "a".repeat(40), range: { kind: "since", sha: "nope" } });
    expect(range.error.code).toBe("invalid");
    w.close();
});

test("the review guide's methods go to the guide, through the engine's host: no model here, it says so", async () => {
    const w = window();
    const r = await w.call("github.guide", { cwd: folder(), repo: "octo/sandbox", number: 1, head: "a".repeat(40), baseRef: "main" });
    expect(r.result).toEqual({ status: "none", error: { code: "no_model", message: "Choose a model in Settings to write guides." } });
    w.close();
});

test("saved views through the server: the built-in ones, saved, hidden, deleted", async () => {
    const w = window();
    expect((await w.call("github.views", {})).result.map((v: any) => v.id)).toEqual(BUILTIN_VIEWS.map((v) => v.id));
    const saved = (await w.call("github.saveView", { view: { id: "bugs", kind: "issue", name: "Bugs", query: "label:bug" } })).result;
    expect(saved.at(-1)).toEqual({ id: "bugs", kind: "issue", name: "Bugs", query: "label:bug" });
    expect((await w.call("github.deleteView", { id: "pr:open" })).error.code).toBe("invalid");
    expect((await w.call("github.deleteView", { id: "bugs" })).result.some((v: any) => v.id === "bugs")).toBe(false);
    w.close();
});

test("views on disk: 0600, a built-in only hidden, a bad one refused, order kept on replace", () => {
    const file = join(folder(), "views.json");
    saveView({ id: "a", kind: "pr", name: "A", query: "is:open" }, file);
    saveView({ id: "b", kind: "pr", name: "B", query: "label:x" }, file);
    saveView({ id: "a", kind: "pr", name: "A2", query: "is:open", repo: "octo/sandbox" }, file);
    saveView({ ...BUILTIN_VIEWS[0]!, name: "renamed?", hidden: true }, file);
    const v = listViews(file);
    expect(v.find((x) => x.id === BUILTIN_VIEWS[0]!.id)).toMatchObject({ name: BUILTIN_VIEWS[0]!.name, hidden: true });
    expect(v.filter((x) => !x.builtin).map((x) => x.name)).toEqual(["A2", "B"]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => saveView({ id: "c", kind: "pr", name: "", query: "" }, file)).toThrow();
    expect(() => saveView({ id: "c", kind: "x" as any, name: "C", query: "" }, file)).toThrow();
    expect(deleteView("b", file).some((x) => x.id === "b")).toBe(false);
});

test("the watch: a light read each minute, the whole pull request only when it changed, to every window showing it", async () => {
    const was = prWatchTiming.everyMs;
    prWatchTiming.everyMs = 30;
    try {
        let signature = "one";
        let probes = 0;
        let reads = 0;
        const sent: { to: unknown; e: any }[] = [];
        const w = new PrWatches({
            probe: async () => (probes++, { signature, updatedAt: 5, head: "h", rate: { remaining: 4000 } }),
            read: async (_t, n) => (reads++, { number: n } as any),
            seen: () => ({ updatedAt: 5, head: "h" }),
            emit: (to, e) => sent.push({ to, e }),
        });
        const a = {};
        const b = {};
        w.set(a, { cwd: "/a", repo: "octo/sandbox" }, 1, true);
        w.set(b, { cwd: "/b", repo: "Octo/Sandbox" }, 1, true);
        expect(w.size).toBe(1);
        await Bun.sleep(120);
        expect(reads).toBe(0);
        expect(probes).toBeGreaterThan(1);
        signature = "two";
        await Bun.sleep(80);
        expect(reads).toBe(1);
        expect(sent.map((s) => [s.to, s.e.cwd])).toEqual([[a, "/a"], [b, "/b"]]);
        // One window stops showing it, the other goes away: nothing more is read.
        w.set(a, { cwd: "/a", repo: "octo/sandbox" }, 1, false);
        w.drop(b);
        expect(w.size).toBe(0);
        const after = probes;
        await Bun.sleep(100);
        expect(probes).toBe(after);
    } finally {
        prWatchTiming.everyMs = was;
    }
});

test("the watch's first light read catches a change since the window's whole read", async () => {
    const was = prWatchTiming.everyMs;
    prWatchTiming.everyMs = 10_000;
    try {
        const sent: any[] = [];
        const w = new PrWatches({ probe: async () => ({ signature: "x", updatedAt: 9, head: "h" }), read: async (_t, n) => ({ number: n }) as any, seen: () => ({ updatedAt: 5, head: "h" }), emit: (_to, e) => sent.push(e) });
        w.set({}, { cwd: "/a", repo: "o/r" }, 1, true);
        for (let i = 0; i < 50 && !sent.length; i++) await Bun.sleep(10);
        expect(sent).toHaveLength(1);
        w.stopAll();
    } finally {
        prWatchTiming.everyMs = was;
    }
});

test("a failed background read is told to the window once, and the whole pull request follows once it works again", async () => {
    const was = prWatchTiming.everyMs;
    prWatchTiming.everyMs = 20;
    try {
        let failing: Error | undefined = ghError("network", "Couldn't reach GitHub.");
        const failed: any[] = [];
        const sent: any[] = [];
        const w = new PrWatches({
            probe: async () => {
                if (failing) throw failing;
                return { signature: "x", updatedAt: 1, head: "h" };
            },
            read: async (_t, n) => ({ number: n }) as any,
            seen: () => ({ updatedAt: 1, head: "h" }),
            emit: (_to, e) => sent.push(e),
            failed: (_to, e) => failed.push(e),
        });
        w.set({}, { cwd: "/a", repo: "o/r" }, 3, true);
        for (let i = 0; i < 50 && !failed.length; i++) await Bun.sleep(10);
        // Backing off, it fails again: told once.
        await Bun.sleep(150);
        expect(failed).toEqual([{ cwd: "/a", repo: "o/r", number: 3, error: { code: "network", message: "Couldn't reach GitHub." } }]);
        // Another kind: told.
        failing = ghError("rate_limited", "GitHub's limit is used up for now.", { retryAt: Date.now() + 30 });
        for (let i = 0; i < 100 && failed.length < 2; i++) await Bun.sleep(10);
        expect(failed[1].error).toMatchObject({ code: "rate_limited", retryAt: expect.any(Number) });
        // A window that starts showing it meanwhile hears how it stands.
        const late = {};
        w.set(late, { cwd: "/b", repo: "o/r" }, 3, true);
        expect(failed[2]).toMatchObject({ cwd: "/b", error: { code: "rate_limited" } });
        // Working again: the whole pull request, though nothing changed.
        failing = undefined;
        for (let i = 0; i < 200 && !sent.length; i++) await Bun.sleep(10);
        expect(sent).toEqual([{ cwd: "/a", repo: "o/r", number: 3, detail: { number: 3 } }, { cwd: "/b", repo: "o/r", number: 3, detail: { number: 3 } }]);
        w.stopAll();
    } finally {
        prWatchTiming.everyMs = was;
    }
});

test("the watch waits for the hour to refill when few points are left, and ends when the pull request is gone", async () => {
    const was = prWatchTiming.everyMs;
    prWatchTiming.everyMs = 20;
    try {
        let probes = 0;
        const low = new PrWatches({ probe: async () => (probes++, { signature: "x", rate: { remaining: 50, resetAt: Date.now() + 60_000 } }), read: async () => ({}) as any, emit: () => {} });
        low.set({}, { cwd: "/a", repo: "o/r" }, 1, true);
        await Bun.sleep(150);
        expect(probes).toBe(1);
        low.stopAll();
        const gone = new PrWatches({ probe: async () => { throw ghError("not_found", "gone"); }, read: async () => ({}) as any, emit: () => {} });
        gone.set({}, { cwd: "/a", repo: "o/r" }, 1, true);
        await Bun.sleep(50);
        expect(gone.size).toBe(0);
    } finally {
        prWatchTiming.everyMs = was;
    }
});

test("github.prWatch from a window: its github.pr events come to it, and stop when it closes", async () => {
    const was = prWatchTiming.everyMs;
    prWatchTiming.everyMs = 40;
    try {
        let signature = "one";
        const host = await fakeApi({ probe: async () => ({ signature }), pr: async (_t: any, n: number) => ({ number: n, title: signature }) });
        const w = window();
        const other = window();
        const cwd = folder();
        expect((await w.call("github.prWatch", { cwd, repo: "octo/sandbox", number: 7, on: true })).result).toBeNull();
        await other.call("github.views", {});
        await Bun.sleep(100);
        signature = "two";
        for (let i = 0; i < 50 && !w.events.some((e) => e.type === "github.pr"); i++) await Bun.sleep(20);
        expect(w.events.find((e) => e.type === "github.pr")).toEqual({ type: "github.pr", cwd, repo: "octo/sandbox", number: 7, detail: { number: 7, title: "two" } });
        expect(other.events.some((e) => e.type === "github.pr")).toBe(false);
        w.close();
        for (let i = 0; i < 50 && host.watches.size; i++) await Bun.sleep(20);
        expect(host.watches.size).toBe(0);
        other.close();
    } finally {
        prWatchTiming.everyMs = was;
    }
});

test("the light read's signature moves with what the window shows", () => {
    const base = { updatedAt: "t", headRefOid: "h", state: "OPEN", mergeStateStatus: "CLEAN", commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] }, comments: { totalCount: 1 }, reviewThreads: { totalCount: 0 }, reviews: { totalCount: 0 } };
    const s = probeSignature(base);
    expect(probeSignature({ ...base, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } })).not.toBe(s);
    expect(probeSignature({ ...base, updatedAt: "u" })).not.toBe(s);
    // One check finishing while the rollup stays pending.
    const counts = (pending: number) => ({ ...base, commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING", contexts: { checkRunCountsByState: [{ state: "PENDING", count: pending }, { state: "SUCCESS", count: 3 - pending }] } } } }] } });
    expect(probeSignature(counts(2))).not.toBe(probeSignature(counts(3)));
    expect(probeSignature({ ...base })).toBe(s);
});

test("an issue's branch: the prefix, its number, a few words of its title", () => {
    expect(issueBranch("cavvy/", 45, "Crash when opening a very large file on Windows!")).toBe("cavvy/45-crash-when-opening-a-very");
    expect(issueBranch("", 7, "!!!")).toBe("7");
});

test("an issue's worktree in a folder that isn't trusted asks for trust, naming the folder", async () => {
    await fakeApi({ issue: async (_t: any, n: number) => ({ number: n, title: "Crash", url: "https://github.com/octo/sandbox/issues/4" }) });
    const w = window();
    const cwd = folder();
    const r = await w.call("github.issueWorktree", { cwd, repo: "octo/sandbox", number: 4 });
    expect(r.error).toMatchObject({ code: "needs_trust", folder: cwd });
    w.close();
});
