// The review guide's RPC (src/server/github-guide.ts) and its cache (src/github/guide-store.ts), with a fake GitHub
// and a fake model: what each window is sent while a guide is written, stopped, fails or goes stale.

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { GuideCompletion, GuideHost } from "../src/github/guide-contract";
import { GuideStore } from "../src/github/guide-store";
import type { GhError, GhGuide, GhGuideState, GhPrDetail, GhPrDiff, GhPrFile, GitHubApi } from "../src/github/types";
import { FAILED_MESSAGE, NO_MODEL_MESSAGE, guideRpc } from "../src/server/github-guide";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
function tmp(): string {
    const d = mkdtempSync(join(tmpdir(), "guide-rpc-"));
    roots.push(d);
    return d;
}

const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const BASE = "b".repeat(40);

function file(path: string, start = 1, n = 5, extra: Partial<GhPrFile> = {}): GhPrFile {
    const lines = Array.from({ length: n }, (_, i) => ({ t: "add" as const, text: `line ${start + i}`, b: start + i }));
    return { path, status: "modified", change: "modified", added: n, removed: 0, hunks: [{ oldStart: start, oldLines: 0, newStart: start, newLines: n, lines }], viewed: "unviewed", ...extra };
}

interface Fake {
    host: GuideHost;
    events: GhGuideState[];
    sent: Parameters<GuideHost["emit"]>[0][];
    prompts: string[];
    timeouts: (number | undefined)[];
    calls: string[];
    /** What the model answers next: its lines, streamed (default) or whole. */
    reply: { lines: string[]; stream?: boolean; fail?: Error; hang?: boolean; ignoreSignal?: boolean; gate?: Promise<void> };
    model: { ref: string; name: string } | undefined;
    files: GhPrFile[];
    since?: GhPrFile[] | Error;
    dir: string;
    closed: Map<number, { state: GhPrDetail["state"]; at?: number }>;
    /** GitHub doesn't answer, nor notice the signal. */
    prHangs?: boolean;
    /** The branch the pull request merges into, and the merge base its diff is from. */
    baseRef: string;
    mergeBase: string;
}

function fake(cwd = tmp()): Fake {
    const f: Fake = {
        events: [],
        sent: [],
        prompts: [],
        timeouts: [],
        calls: [],
        reply: { lines: [] },
        model: { ref: "anthropic:claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
        files: [file("src/core.ts", 1, 20), file("src/use.ts", 10, 5), file("test/core.test.ts", 1, 8), file("package-lock.json", 1, 50)],
        dir: join(cwd, "guides"),
        closed: new Map(),
        baseRef: "main",
        mergeBase: BASE,
        host: undefined as unknown as GuideHost,
    };
    const api = {
        async pr(_t, n) {
            f.calls.push(`pr ${n}`);
            if (f.prHangs) await new Promise(() => {});
            const c = f.closed.get(n);
            return { repo: "o/r", number: n, title: "Add core", body: "It adds core.", author: "kim", state: c?.state ?? "open", closedAt: c?.at, mergedAt: c?.state === "merged" ? c.at : undefined, head: { ref: "feat", sha: H1, fork: false }, base: { ref: f.baseRef, sha: BASE } } as unknown as GhPrDetail;
        },
        async prCommits() {
            return [{ sha: H1, subject: "add core", author: "kim", at: 0 }];
        },
        async prDiff(_t, n, o) {
            f.calls.push(`diff ${n} ${o.range?.kind ?? "all"}${o.path ? ` ${o.path}` : ""}`);
            if (o.range?.kind === "since") {
                if (f.since instanceof Error) throw f.since;
                return { repo: "o/r", number: n, head: o.head, base: o.range.sha, range: o.range, source: "local", files: f.since ?? [], added: 0, removed: 0 } satisfies GhPrDiff;
            }
            if (o.path) return { repo: "o/r", number: n, head: o.head, base: BASE, range: { kind: "all" }, source: "local", files: [file(o.path, 1, 30)], added: 0, removed: 0 } satisfies GhPrDiff;
            return { repo: "o/r", number: n, head: o.head, base: f.mergeBase, range: { kind: "all" }, source: "local", files: f.files, added: 0, removed: 0 } satisfies GhPrDiff;
        },
    } as Partial<GitHubApi> as GitHubApi;
    f.host = {
        api,
        dir: f.dir,
        log: () => {},
        emit: (e) => {
            f.events.push(e.state);
            f.sent.push(e);
        },
        model: async () => f.model,
        async complete(_cwd, req): Promise<GuideCompletion> {
            f.prompts.push(req.prompt);
            f.timeouts.push(req.timeoutMs);
            const r = f.reply;
            if (r.fail) {
                const lines = r.lines;
                for (const l of lines) req.onText?.(`${l}\n`);
                throw r.fail;
            }
            if (r.hang || r.gate) {
                for (const l of r.lines) req.onText?.(`${l}\n`);
                if (r.gate) await r.gate;
                else
                    await new Promise((_, reject) => {
                        if (!r.ignoreSignal) req.signal.addEventListener("abort", () => reject(new Error("aborted")));
                    });
                return { text: "", model: "m" };
            }
            if (r.stream === false) return { text: r.lines.join("\n"), model: "m", cost: 0.01, tokens: { input: 1000, output: 100 } };
            for (const l of r.lines) req.onText?.(`${l}\n`);
            return { text: r.lines.join("\n"), model: "m", cost: 0.01, tokens: { input: 1000, output: 100 } };
        },
    };
    return f;
}

const GOOD = [
    '{"overview": "Adds core and uses it."}',
    '{"title": "The core", "why": "Read it first.", "spots": [{"path": "src/core.ts", "start": 1, "end": 10}]}',
    '{"title": "Its caller", "why": "Uses core.", "spots": [{"path": "src/use.ts", "start": 500, "end": 600}, {"path": "src/elsewhere.ts", "start": 1}]}',
    '{"title": "Nowhere", "why": "Not in the diff.", "spots": [{"path": "README.md"}]}',
];

async function settled(f: Fake): Promise<GhGuideState> {
    for (let i = 0; i < 1000; i++) {
        const last = f.events.at(-1);
        if (last && (last.status === "ready" || last.status === "failed")) return last;
        await Bun.sleep(5);
    }
    throw new Error(`no end: ${JSON.stringify(f.events.at(-1))}`);
}

const where = { cwd: "/repo", repo: "o/r", number: 12 };

test("a guide streams stop by stop, is checked on the diff, kept, and shown at once afterwards", async () => {
    const f = fake();
    f.reply = { lines: GOOD };
    const started = await guideRpc(f.host).write({ ...where, head: H1 });
    expect(started).toMatchObject({ status: "writing", model: "anthropic:claude-sonnet-5-5", modelName: "Claude Sonnet 5.5", partial: [] });
    const end = await settled(f);
    // One event per stop as it came, then the guide.
    expect(f.events.map((e) => [e.status, e.partial?.length])).toEqual([["writing", 1], ["writing", 2], ["ready", undefined]]);
    const g = end.guide!;
    expect(g).toMatchObject({ repo: "o/r", number: 12, head: H1, base: BASE, model: "anthropic:claude-sonnet-5-5", modelName: "Claude Sonnet 5.5", overview: "Adds core and uses it.", cost: 0.01, tokens: { input: 1000, output: 100 } });
    expect(g.stops).toEqual([
        { id: "s1", title: "The core", why: "Read it first.", spots: [{ path: "src/core.ts", start: 1, end: 10 }] },
        // Lines that aren't in the diff: the file only. A path that isn't: dropped. A stop left with nothing: dropped.
        { id: "s2", title: "Its caller", why: "Uses core.", spots: [{ path: "src/use.ts" }] },
    ]);
    expect(g.rest).toEqual(["test/core.test.ts", "package-lock.json"]);
    expect(g.unread).toBeUndefined();
    // The lockfile is listed for the model, not shown.
    expect(f.prompts[0]).toContain("package-lock.json  +50 -0  (lockfile, not shown)");
    expect(f.prompts[0]).not.toContain("=== package-lock.json");

    // Kept on disk, 0600, under <owner>/<name>/<number>/<head>-<base>.json; another window (a new RPC) shows it at once.
    const kept = join(f.dir, "o", "r", "12", `${H1}-${BASE}.json`);
    expect(statSync(kept).mode & 0o777).toBe(0o600);
    const again = await guideRpc(f.host).guide({ ...where, head: H1 });
    expect(again).toMatchObject({ status: "ready", guide: { head: H1, overview: "Adds core and uses it." } });
});

test("a model that answers whole gives the same guide", async () => {
    const f = fake();
    f.reply = { lines: GOOD, stream: false };
    await guideRpc(f.host).write({ ...where, head: H1 });
    const end = await settled(f);
    expect(end.guide!.stops.map((s) => s.title)).toEqual(["The core", "Its caller"]);
    expect(f.events.map((e) => e.status)).toEqual(["writing", "writing", "ready"]);
});

test("asking again while it's written joins it; nothing is asked twice", async () => {
    const f = fake();
    let open!: () => void;
    f.reply = { lines: GOOD.slice(0, 2), gate: new Promise((r) => (open = r)) };
    const rpc = guideRpc(f.host);
    await rpc.write({ ...where, head: H1 });
    const again = await rpc.write({ ...where, head: H1 });
    expect(again.status).toBe("writing");
    expect((await rpc.guide({ ...where, head: H1 })).status).toBe("writing");
    open();
    await settled(f);
    expect(f.prompts.length).toBe(1);
});

test("Stop ends it at once, keeping the stops so far, even when the model doesn't notice", async () => {
    const f = fake();
    f.reply = { lines: GOOD.slice(0, 2), hang: true, ignoreSignal: true };
    const rpc = guideRpc(f.host);
    await rpc.write({ ...where, head: H1 });
    while (!f.events.length) await Bun.sleep(2);
    await rpc.cancel({ ...where });
    const end = await settled(f);
    expect(end).toMatchObject({ status: "failed", error: { code: "cancelled" }, partial: [{ id: "s1", title: "The core" }] });
    // Shown again for that head until the next try; nothing kept on disk.
    expect(await rpc.guide({ ...where, head: H1 })).toMatchObject({ status: "failed", error: { code: "cancelled" } });
    expect(await new GuideStore(f.dir).list("o/r", 12)).toEqual([]);
});

test("a model that takes too long fails as timed out, keeping its stops", async () => {
    const f = fake();
    f.reply = { lines: GOOD.slice(0, 2), hang: true };
    await guideRpc(f.host, { timeoutMs: 30 }).write({ ...where, head: H1 });
    expect(await settled(f)).toMatchObject({ status: "failed", error: { code: "timeout", message: FAILED_MESSAGE }, partial: [{ title: "The core" }] });
});

test("the model failing, or answering nothing usable, says the guide couldn't be written", async () => {
    const f = fake();
    f.reply = { lines: GOOD.slice(0, 2), fail: new Error("HTTP 529 overloaded") };
    await guideRpc(f.host).write({ ...where, head: H1 });
    expect(await settled(f)).toMatchObject({ status: "failed", error: { code: "failed", message: FAILED_MESSAGE }, partial: [{ title: "The core" }] });

    const g = fake();
    g.reply = { lines: ["I can't help with that.", '{"title": "Ghost", "spots": [{"path": "nope.ts"}]}'] };
    await guideRpc(g.host).write({ ...where, head: H1 });
    expect(await settled(g)).toMatchObject({ status: "failed", error: { code: "empty", message: FAILED_MESSAGE } });
});

test("no model: the page says to choose one, before and after asking", async () => {
    const f = fake();
    f.model = undefined;
    const rpc = guideRpc(f.host);
    expect(await rpc.guide({ ...where, head: H1 })).toEqual({ status: "none", error: { code: "no_model", message: NO_MODEL_MESSAGE } });
    expect(await rpc.write({ ...where, head: H1 })).toEqual({ status: "failed", error: { code: "no_model", message: NO_MODEL_MESSAGE } });
    expect(f.events.at(-1)).toMatchObject({ status: "failed", error: { code: "no_model" } });

    // A model that can't answer one-off requests (an agent that runs whole turns only).
    const g = fake();
    g.reply = { lines: [], fail: Object.assign(new Error("runs whole turns only"), { code: "no_model" }) as GhError };
    await guideRpc(g.host).write({ ...where, head: H1 });
    expect(await settled(g)).toMatchObject({ status: "failed", error: { code: "no_model", message: NO_MODEL_MESSAGE } });
});

test("after new commits, the earlier guide shows as stale with the stops on changed files marked", async () => {
    const f = fake();
    f.reply = { lines: GOOD };
    const rpc = guideRpc(f.host);
    await rpc.write({ ...where, head: H1 });
    await settled(f);

    f.since = [file("src/use.ts")];
    const s = await rpc.guide({ ...where, head: H2 });
    expect(s.status).toBe("ready");
    expect(s.stale).toEqual({ files: ["src/use.ts"] });
    expect(s.guide!.head).toBe(H1);
    expect(s.guide!.stops.map((x) => [x.title, x.changedSince ?? false])).toEqual([["The core", false], ["Its caller", true]]);
    // Asked again: the comparison isn't made twice.
    await rpc.guide({ ...where, head: H2 });
    expect(f.calls.filter((c) => c.includes("since")).length).toBe(1);

    // When the earlier head can't be compared (gone after a force push): stale, no stop marked.
    const g = fake(join(f.dir, ".."));
    g.since = new Error("gone");
    const t = await guideRpc(g.host).guide({ ...where, head: "3".repeat(40) });
    expect(t).toMatchObject({ status: "ready", stale: { files: [] } });
    expect(t.guide!.stops.some((x) => x.changedSince)).toBe(false);

    // Writing for the new head: a guide of its own, and the earlier one kept.
    f.events.length = 0;
    await rpc.write({ ...where, head: H2 });
    await settled(f);
    expect((await rpc.guide({ ...where, head: H2 })).stale).toBeUndefined();
    expect((await new GuideStore(f.dir).list("o/r", 12)).map((x) => x.head)).toEqual([H2, H1]);
});

test("a new head while one is written: the old one is dropped without a word", async () => {
    const f = fake();
    let open!: () => void;
    f.reply = { lines: GOOD.slice(0, 2), gate: new Promise((r) => (open = r)) };
    const rpc = guideRpc(f.host);
    await rpc.write({ ...where, head: H1 });
    f.reply = { lines: GOOD };
    await rpc.write({ ...where, head: H2 });
    const end = await settled(f);
    open();
    await Bun.sleep(20);
    expect(end.guide!.head).toBe(H2);
    expect(f.events.filter((e) => e.status === "failed")).toEqual([]);
});

test("files the diff left out for their size are read one by one when there's room", async () => {
    const f = fake();
    f.files = [file("src/core.ts", 1, 5), { ...file("src/huge.ts", 1, 30), hunks: [], deferred: true }];
    f.reply = { lines: ['{"title": "Huge", "why": "", "spots": [{"path": "src/huge.ts", "start": 3, "end": 4}]}'] };
    await guideRpc(f.host).write({ ...where, head: H1 });
    const end = await settled(f);
    expect(f.calls).toContain("diff 12 all src/huge.ts");
    expect(f.prompts[0]).toContain("=== src/huge.ts");
    expect(end.guide!.stops[0]!.spots).toEqual([{ path: "src/huge.ts", start: 3, end: 4 }]);
});

test("a file the model was shown only part of is marked in the guide, on its stop and in the list of those", async () => {
    const f = fake();
    // One file far over a file's share; the others read whole.
    f.files = [file("src/core.ts", 1, 5), file("src/long.ts", 1, 4000), file("src/other.ts", 1, 3)];
    f.reply = { lines: ['{"overview": "Long."}', '{"title": "Both", "why": "", "spots": [{"path": "src/long.ts", "start": 3, "end": 9}, {"path": "src/core.ts", "start": 1, "end": 2}]}'] };
    await guideRpc(f.host).write({ ...where, head: H1 });
    // While it's written, the stop says so already.
    const end = await settled(f);
    expect(f.events[0]!.partial![0]!.spots).toEqual([{ path: "src/long.ts", partly: true, start: 3, end: 9 }, { path: "src/core.ts", start: 1, end: 2 }]);
    expect(end.guide!.partly).toEqual(["src/long.ts"]);
    expect(end.guide!.stops[0]!.spots[0]).toEqual({ path: "src/long.ts", partly: true, start: 3, end: 9 });
    expect(end.guide!.unread).toBeUndefined();
    expect(f.prompts[0]).toContain("src/long.ts  +4000 -0  (shown in part)");
    // Kept with the guide: shown again as it was.
    expect((await guideRpc(f.host).guide({ ...where, head: H1 })).guide!.partly).toEqual(["src/long.ts"]);
});

test("the store keeps five heads a pull request, refuses names that aren't a repository, and drops closed pull requests' guides", async () => {
    const dir = tmp();
    const store = new GuideStore(dir);
    const g = (head: string, at: number, number = 1): GhGuide => ({ repo: "o/r", number, head, base: BASE, model: "m", createdAt: at, overview: "", stops: [], rest: [] });
    for (let i = 1; i <= 7; i++) await store.save(g(String(i).repeat(40), i));
    expect((await store.list("o/r", 1)).map((x) => x.head[0])).toEqual(["7", "6", "5", "4", "3"]);
    expect(await store.forHead("o/r", 1, "1".repeat(40))).toBeUndefined();
    await expect(store.save({ ...g(H1, 1), repo: "../../etc" })).rejects.toThrow();
    await expect(store.save({ ...g(H1, 1), repo: "o/.." })).rejects.toThrow();
    expect(await store.list("../x", 1)).toEqual([]);
    // A file that isn't a guide is passed over.
    writeFileSync(join(dir, "o", "r", "1", `${H2}-${BASE}.json`), "{not json");
    expect((await store.list("o/r", 1)).length).toBe(5);

    // Guides untouched for over 30 days: only those pull requests are asked about.
    await store.save(g(H1, 1, 2));
    await store.save(g(H1, 1, 3));
    const old = (Date.now() - 40 * 86_400_000) / 1000;
    for (const n of ["2", "3"]) for (const name of readdirSync(join(dir, "o", "r", n))) utimesSync(join(dir, "o", "r", n, name), old, old);
    expect(await store.idle("o/r", 99, 30)).toEqual(expect.arrayContaining([2, 3]));
    expect(await store.idle("o/r", 2, 30)).toEqual([3]);
});

test("writing a guide removes guides of pull requests closed more than 30 days ago, and keeps open ones'", async () => {
    const f = fake();
    const store = new GuideStore(f.dir);
    const g = (number: number): GhGuide => ({ repo: "o/r", number, head: H1, base: BASE, model: "m", createdAt: 1, overview: "", stops: [], rest: [] });
    for (const n of [2, 3, 4]) await store.save(g(n));
    const old = (Date.now() - 40 * 86_400_000) / 1000;
    for (const n of ["2", "3", "4"]) for (const name of readdirSync(join(f.dir, "o", "r", n))) utimesSync(join(f.dir, "o", "r", n, name), old, old);
    f.closed.set(2, { state: "merged", at: Date.now() - 35 * 86_400_000 });
    f.closed.set(3, { state: "closed", at: Date.now() - 2 * 86_400_000 });
    f.reply = { lines: GOOD };
    await guideRpc(f.host).write({ ...where, head: H1 });
    await settled(f);
    for (let i = 0; i < 100 && (await store.list("o/r", 2)).length; i++) await Bun.sleep(5);
    expect((await store.list("o/r", 2)).length).toBe(0);
    expect((await store.list("o/r", 3)).length).toBe(1);
    expect((await store.list("o/r", 4)).length).toBe(1);
});

test("two windows asking at the same moment share one guide", async () => {
    const f = fake();
    f.reply = { lines: GOOD };
    const rpc = guideRpc(f.host);
    const [a, b] = await Promise.all([rpc.write({ ...where, head: H1 }), rpc.write({ ...where, head: H1 })]);
    expect(a).toBe(b);
    await settled(f);
    expect(f.prompts.length).toBe(1);
});

test("once a model is chosen, 'no model' isn't shown any more", async () => {
    const f = fake();
    f.model = undefined;
    const rpc = guideRpc(f.host);
    await rpc.write({ ...where, head: H1 });
    f.model = { ref: "anthropic:claude-haiku-5-5", name: "Claude Haiku 5.5" };
    expect(await rpc.guide({ ...where, head: H1 })).toEqual({ status: "none", model: "anthropic:claude-haiku-5-5", modelName: "Claude Haiku 5.5" });
});

test("Stop ends it while GitHub is still being read", async () => {
    const f = fake();
    f.prHangs = true;
    const rpc = guideRpc(f.host);
    await rpc.write({ ...where, head: H1 });
    await rpc.cancel({ ...where });
    expect(await settled(f)).toMatchObject({ status: "failed", error: { code: "cancelled" } });
    expect(f.prompts.length).toBe(0);
});

test("a large lockfile doesn't keep deferred hand-written files from being read, and a deferred lockfile isn't fetched", async () => {
    const f = fake();
    f.files = [file("package-lock.json", 1, 20_000), { ...file("yarn.lock", 1, 30), hunks: [], deferred: true }, { ...file("src/huge.ts", 1, 30), hunks: [], deferred: true }];
    f.reply = { lines: ['{"title": "Huge", "why": "", "spots": [{"path": "src/huge.ts", "start": 3, "end": 4}]}'] };
    await guideRpc(f.host).write({ ...where, head: H1 });
    await settled(f);
    expect(f.calls).toContain("diff 12 all src/huge.ts");
    expect(f.calls).not.toContain("diff 12 all yarn.lock");
});

test("a retarget (the same head, a new base) shows the guide as written for an earlier version, and a new one is its own", async () => {
    const f = fake();
    f.baseRef = "feat-a";
    f.reply = { lines: GOOD };
    const rpc = guideRpc(f.host);
    await rpc.write({ ...where, head: H1, baseRef: "feat-a" });
    const first = (await settled(f)).guide!;
    expect(first).toMatchObject({ head: H1, base: BASE, baseRef: "feat-a" });
    expect(await rpc.guide({ ...where, head: H1, baseRef: "feat-a" })).toMatchObject({ status: "ready", guide: { baseRef: "feat-a" } });
    // Asked without a base: the head decides, as before.
    expect((await rpc.guide({ ...where, head: H1 })).stale).toBeUndefined();

    // The pull request under it merged: retargeted onto main, same head. No comparison is read for it.
    const calls = f.calls.length;
    const s = await rpc.guide({ ...where, head: H1, baseRef: "main" });
    expect(s).toMatchObject({ status: "ready", stale: { files: [] }, guide: { baseRef: "feat-a" } });
    expect(f.calls.length).toBe(calls);

    // The window has the diff: its merge base decides, whatever the branch is called.
    expect((await rpc.guide({ ...where, head: H1, baseRef: "main", mergeBase: BASE })).stale).toBeUndefined();
    expect((await rpc.guide({ ...where, head: H1, baseRef: "feat-a", mergeBase: "c".repeat(40) })).stale).toEqual({ files: [] });

    // Written again for main (a squash merge moved the merge base): kept beside the first, and current.
    f.baseRef = "main";
    f.mergeBase = "c".repeat(40);
    f.events.length = 0;
    await rpc.write({ ...where, head: H1, baseRef: "main" });
    await settled(f);
    expect(await rpc.guide({ ...where, head: H1, baseRef: "main" })).toMatchObject({ status: "ready", guide: { baseRef: "main", base: "c".repeat(40) } });
    expect((await new GuideStore(f.dir).list("o/r", 12)).map((g) => g.baseRef)).toEqual(["main", "feat-a"]);
});

test("a guide being written for the old base isn't joined after a retarget", async () => {
    const f = fake();
    f.baseRef = "feat-a";
    let open!: () => void;
    f.reply = { lines: GOOD.slice(0, 2), gate: new Promise((r) => (open = r)) };
    const rpc = guideRpc(f.host);
    await rpc.write({ ...where, head: H1, baseRef: "feat-a" });
    while (!f.prompts.length) await Bun.sleep(2);
    expect((await rpc.guide({ ...where, head: H1, baseRef: "main" })).status).toBe("none");
    expect(f.sent.at(-1)).toMatchObject({ head: H1, baseRef: "feat-a", mergeBase: BASE });
    f.baseRef = "main";
    f.reply = { lines: GOOD };
    await rpc.write({ ...where, head: H1, baseRef: "main" });
    const end = await settled(f);
    open();
    expect(f.prompts.length).toBe(2);
    expect(end.guide!.baseRef).toBe("main");
});

test("the model is told the guide's time limit, so a CLI's one-off isn't ended sooner", async () => {
    const f = fake();
    f.reply = { lines: GOOD };
    await guideRpc(f.host).write({ ...where, head: H1 });
    await settled(f);
    expect(f.timeouts).toEqual([180_000]);
    const g = fake();
    g.model = { ref: "claude-code:default", name: "Claude Code" };
    g.reply = { lines: GOOD };
    await guideRpc(g.host).write({ ...where, head: H1 });
    await settled(g);
    expect(g.timeouts).toEqual([240_000]);
});
