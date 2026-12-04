// A pull request's diff (src/github/diff.ts): fetched into Cavvy's refs and read with Git in a trusted folder, from
// a bare "github.com" remote (the fake git maps its URL to a local repository); GitHub's copy, with its reason, in
// an untrusted folder, a shallow or partial clone, or when the fetch fails; the refs removed once it's merged.
import { afterAll, expect, test, setDefaultTimeout } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";
setDefaultTimeout(60_000);

const iso = isolate();
const saved = { ...process.env };
const realGit = Bun.which("git")!;
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_") || key.startsWith("GH_") || key === "GITHUB_TOKEN") delete process.env[key];
const bin = join(iso.home, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "git"), `#!${process.execPath} --no-env-file\nimport ${JSON.stringify(new URL("./fixtures/fake-pr-git.ts", import.meta.url).href)};\n`);
chmodSync(join(bin, "git"), 0o755);
Object.assign(process.env, {
    PATH: `${bin}:${saved.PATH}`, FAKE_PR_GIT: realGit, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
});
afterAll(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    iso.cleanup();
});

const { githubApi } = await import("../src/github/api");
const { parsePatch, githubFileOf, fileLines } = await import("../src/github/diff");
const { trustFolder } = await import("../src/config/trust");

const URL_ = "https://github.com/example/project.git";
const REPO = "example/project";
function git(cwd: string, ...args: string[]) {
    const r = Bun.spawnSync([realGit, ...args], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
}

let n = 0;
/** A bare remote with main and pull request #5's branch, and a clone whose origin is its github.com URL. */
function setup(more?: (seed: string) => void) {
    const root = join(realpathSync(iso.home), `diff-${n++}`);
    mkdirSync(root);
    const remote = join(root, "remote.git");
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    const seed = join(root, "seed");
    git(root, "init", "-q", "-b", "main", seed);
    writeFileSync(join(seed, "a.txt"), Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    writeFileSync(join(seed, "gone.txt"), "bye\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-qm", "first");
    git(seed, "push", "-q", remote, "main");
    git(seed, "switch", "-q", "-c", "feature");
    writeFileSync(join(seed, "a.txt"), Array.from({ length: 30 }, (_, i) => (i === 14 ? "line 15 changed" : `line ${i + 1}`)).join("\n") + "\n");
    writeFileSync(join(seed, "b.txt"), "new\n");
    more?.(seed);
    git(seed, "rm", "-q", "gone.txt");
    git(seed, "add", "-A");
    git(seed, "commit", "-qm", "feature: one");
    const first = git(seed, "rev-parse", "HEAD");
    writeFileSync(join(seed, "b.txt"), "newer\n");
    git(seed, "commit", "-qam", "feature: two");
    const head = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "-q", remote, `${head}:refs/pull/5/head`);
    // main moves on after the branch: the diff is from where they meet.
    git(seed, "switch", "-q", "main");
    writeFileSync(join(seed, "c.txt"), "main only\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-qm", "main moves");
    git(seed, "push", "-q", remote, "main");
    const base = git(seed, "rev-parse", "HEAD");
    const mergeBase = git(seed, "merge-base", base, head);
    process.env.FAKE_PR_REMOTE = remote;
    const clone = (name: string, ...extra: string[]) => {
        const cwd = join(root, name);
        git(root, "clone", "-q", ...extra, `file://${remote}`, cwd);
        git(cwd, "remote", "set-url", "origin", URL_);
        return cwd;
    };
    return { root, remote, seed, first, head, base, mergeBase, clone };
}

/** gh, faked: PR_FILES answers with the head and base; REST pulls/files with GitHub's copy; the detail as `state`. */
function fakeGh(s: { head: string; base: string; mergeBase?: string }, o: { state?: string; now?: string } = {}) {
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[], _signal?: AbortSignal, stdin?: string) => {
        calls.push(args);
        const body = stdin ? JSON.parse(stdin) : undefined;
        const q: string = body?.query ?? "";
        if (q.includes("files(first: 100")) {
            return { code: 0, err: "", out: JSON.stringify({ data: { rateLimit: { remaining: 4000 }, repository: { pullRequest: { headRefOid: s.head, baseRefOid: s.base, baseRefName: "main", changedFiles: 3, files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "a.txt", viewerViewedState: "VIEWED" }, { path: "b.txt", viewerViewedState: "DISMISSED" }, { path: "gone.txt", viewerViewedState: "UNVIEWED" }] } } } } }) };
        }
        if (q.includes("{ headRefOid baseRefOid } }")) return { code: 0, err: "", out: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: o.now ?? s.head, baseRefOid: s.base } } } }) };
        if (args.some((a) => a.startsWith(`repos/${REPO}/compare/`) && a.endsWith("?per_page=1&page=1000"))) return { code: 0, err: "", out: JSON.stringify({ merge_base_commit: { sha: s.mergeBase } }) };
        if (args.includes(`repos/${REPO}/pulls/5/files?per_page=100&page=1`)) {
            return { code: 0, err: "", out: JSON.stringify([
                { filename: "a.txt", status: "modified", additions: 1, deletions: 1, patch: "@@ -12,7 +12,7 @@ line 11\n line 12\n line 13\n line 14\n-line 15\n+line 15 changed\n line 16\n line 17\n line 18" },
                { filename: "b.txt", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+newer" },
                { filename: "gone.txt", status: "removed", additions: 0, deletions: 1, patch: "@@ -1 +0,0 @@\n-bye" },
            ]) };
        }
        if (q.includes("query($owner: String!, $name: String!, $number: Int!) {\n  viewer")) {
            const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/github/pr-2.json"), "utf-8"));
            fixture.data.repository.pullRequest.state = o.state ?? "OPEN";
            fixture.data.repository.pullRequest.number = 5;
            return { code: 0, err: "", out: JSON.stringify(fixture) };
        }
        if (q.includes("pullRequests(states: OPEN")) return { code: 0, err: "", out: JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }) };
        return { code: 1, err: `unexpected gh ${args.join(" ")}`, out: "" };
    };
    return { run, calls };
}

test("a trusted folder: fetched into Cavvy's refs, read with Git from the merge base", async () => {
    const s = setup();
    const cwd = s.clone("project");
    trustFolder(cwd);
    const gh = fakeGh(s);
    const api = githubApi({ gh: gh.run });
    const d = await api.prDiff({ cwd, repo: REPO }, 5, { head: s.head });
    expect(d).toMatchObject({ source: "local", head: s.head, repo: REPO, number: 5, base: s.mergeBase });
    expect(d.why).toBeUndefined();
    // c.txt is main's, after the branch: not the pull request's.
    expect(d.files.map((f) => [f.path, f.change, f.added, f.removed, f.viewed])).toEqual([
        ["a.txt", "modified", 1, 1, "viewed"],
        ["b.txt", "added", 1, 0, "dismissed"],
        ["gone.txt", "deleted", 0, 1, "unviewed"],
    ]);
    expect(git(cwd, "rev-parse", "refs/cavvy/pr/5/head")).toBe(s.head);
    expect(git(cwd, "rev-parse", "refs/cavvy/pr/5/base")).toBe(s.base);
    // Nothing else changed: no branch, no remote-tracking branch, the checkout as it was.
    expect(git(cwd, "branch", "-a", "--format=%(refname)").split("\n").sort()).toEqual(["refs/heads/main", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    expect(git(cwd, "status", "--porcelain")).toBe("");
    // One file, every line as context.
    const one = await api.prDiff({ cwd, repo: REPO }, 5, { head: s.head, path: "a.txt", full: true });
    expect(one.files).toHaveLength(1);
    expect(one.files[0]!.hunks[0]!.lines).toHaveLength(31);
    // One commit; since a head.
    const c = await api.prDiff({ cwd, repo: REPO }, 5, { head: s.head, range: { kind: "commit", sha: s.first } });
    expect(c.files.map((f) => f.path)).toEqual(["a.txt", "b.txt", "gone.txt"]);
    const since = await api.prDiff({ cwd, repo: REPO }, 5, { head: s.head, range: { kind: "since", sha: s.first } });
    expect(since.files.map((f) => [f.path, f.added, f.removed])).toEqual([["b.txt", 1, 1]]);
    expect(since.rewritten).toBeUndefined();
});

test("a file's diff stops at the review pane's lines, unless Files asks for the whole of it", async () => {
    const s = setup((seed) => {
        writeFileSync(join(seed, "long.txt"), Array.from({ length: 2400 }, (_, i) => `long ${i + 1}`).join("\n") + "\n");
        writeFileSync(join(seed, "z.txt"), "z\n");
    });
    const cwd = s.clone("project");
    trustFolder(cwd);
    const api = githubApi({ gh: fakeGh(s).run });
    const t = { cwd, repo: REPO };
    const long = (d: Awaited<ReturnType<typeof api.prDiff>>) => d.files.find((f) => f.path === "long.txt")!;
    const lines = (f: { hunks: { lines: unknown[] }[] }) => f.hunks.reduce((n, h) => n + h.lines.length, 0);
    // As it was, and as the guide and the agent's tools still get it: 1,500 lines, and it says the rest is left out.
    const cutShort = long(await api.prDiff(t, 5, { head: s.head }));
    expect([lines(cutShort), cutShort.truncated, cutShort.added]).toEqual([1500, true, 2400]);
    expect(long(await api.prDiff(t, 5, { head: s.head, path: "long.txt" })).truncated).toBe(true);
    // Asked for whole, by itself: every line, to the last.
    const whole = long(await api.prDiff(t, 5, { head: s.head, path: "long.txt", whole: true }));
    expect([lines(whole), whole.truncated, whole.deferred]).toEqual([2400, undefined, undefined]);
    expect(whole.hunks[0]!.lines.at(-1)).toMatchObject({ t: "add", text: "long 2400", b: 2400 });
    // In a list with room for it: whole there too, and the file after it with it.
    const roomy = await api.prDiff(t, 5, { head: s.head, lines: 2500, whole: true });
    expect([lines(long(roomy)), long(roomy).truncated, long(roomy).deferred]).toEqual([2400, undefined, undefined]);
    expect(roomy.files.find((f) => f.path === "z.txt")!.hunks).toHaveLength(1);
    // In a list without room: left for its own request (no lines, and not said to be cut), with the files after it.
    const tight = await api.prDiff(t, 5, { head: s.head, lines: 1000, whole: true });
    expect([lines(long(tight)), long(tight).truncated, long(tight).deferred, long(tight).added]).toEqual([0, undefined, true, 2400]);
    expect(tight.files.find((f) => f.path === "z.txt")!.deferred).toBe(true);
    expect(tight.files.find((f) => f.path === "a.txt")!.hunks).toHaveLength(1);
    // A list of names only (no room for any line): every file left for its own request, none said to be cut.
    const names = await api.prDiff(t, 5, { head: s.head, lines: 0, whole: true });
    expect(names.files.filter((f) => f.added + f.removed > 0).map((f) => [f.hunks.length, f.deferred, f.truncated])).toEqual(names.files.filter((f) => f.added + f.removed > 0).map(() => [0, true, undefined]));
    expect(long(names).added).toBe(2400);
    // The same list not asked whole: unchanged.
    expect(long(await api.prDiff(t, 5, { head: s.head, lines: 2500 })).truncated).toBe(true);
});

test("how much of a file's diff is made: all of it by itself; in a list, a line past the list's budget", () => {
    expect(fileLines({})).toBeUndefined();
    expect(fileLines({ lines: 2500, path: "a.txt" })).toBeUndefined();
    expect(fileLines({ whole: true, path: "a.txt", lines: 2500 })).toBe(Number.MAX_SAFE_INTEGER);
    expect(fileLines({ whole: true })).toBe(Number.MAX_SAFE_INTEGER);
    expect(fileLines({ whole: true, lines: 2500 })).toBe(2501);
    expect(fileLines({ whole: true, lines: 0 })).toBe(1);
});

test("since a head the history no longer has: the two compared directly", async () => {
    const s = setup();
    // A version of the branch that was force-pushed away: not an ancestor of the head.
    git(s.seed, "switch", "-q", "-c", "old", `${s.first}~1`);
    writeFileSync(join(s.seed, "b.txt"), "old version\n");
    git(s.seed, "add", "-A");
    git(s.seed, "commit", "-qm", "old");
    const old = git(s.seed, "rev-parse", "HEAD");
    git(s.seed, "push", "-q", s.remote, `${old}:refs/heads/old`);
    const cwd = s.clone("project");
    trustFolder(cwd);
    const api = githubApi({ gh: fakeGh(s).run });
    const d = await api.prDiff({ cwd, repo: REPO }, 5, { head: s.head, range: { kind: "since", sha: old } });
    expect(d.rewritten).toBe(true);
    expect(d.files.map((f) => f.path)).toContain("b.txt");
});

test("untrusted, shallow, partial: GitHub's copy, and why", async () => {
    const s = setup();
    const untrusted = s.clone("untrusted");
    const shallow = s.clone("shallow", "--depth", "1");
    const partial = s.clone("partial");
    git(partial, "config", "extensions.partialclone", "origin");
    trustFolder(shallow);
    trustFolder(partial);
    for (const [cwd, why] of [[untrusted, "untrusted"], [shallow, "shallow"], [partial, "shallow"]] as const) {
        const api = githubApi({ gh: fakeGh(s).run });
        const d = await api.prDiff({ cwd, repo: REPO }, 5, { head: s.head });
        // Where the branch left main, as the local diff says it: not main's tip.
        expect(d).toMatchObject({ source: "github", why, base: s.mergeBase });
        expect(d.files.map((f) => [f.path, f.change, f.added, f.removed, f.viewed])).toEqual([
            ["a.txt", "modified", 1, 1, "viewed"],
            ["b.txt", "added", 1, 0, "dismissed"],
            ["gone.txt", "deleted", 0, 1, "unviewed"],
        ]);
        expect(d.files[0]!.hunks[0]).toMatchObject({ oldStart: 12, newStart: 12, oldLines: 7, newLines: 7 });
        // Nothing fetched into it.
        expect(git(cwd, "for-each-ref", "refs/cavvy/")).toBe("");
    }
});

test("GitHub's copy is refused when the pull request moved while it was read", async () => {
    const s = setup();
    const cwd = s.clone("untrusted");
    const e = await githubApi({ gh: fakeGh(s, { now: "9".repeat(40) }).run }).prDiff({ cwd, repo: REPO }, 5, { head: s.head }).catch((x) => x);
    expect(e.code).toBe("stale");
});

test("a symbolic ref under refs/cavvy is removed, not written through", async () => {
    const s = setup();
    const cwd = s.clone("project");
    trustFolder(cwd);
    git(cwd, "symbolic-ref", "refs/cavvy/pr/5/head", "refs/heads/main");
    const main = git(cwd, "rev-parse", "refs/heads/main");
    await githubApi({ gh: fakeGh(s).run }).prDiff({ cwd, repo: REPO }, 5, { head: s.head });
    expect(git(cwd, "rev-parse", "refs/heads/main")).toBe(main);
    expect(git(cwd, "rev-parse", "refs/cavvy/pr/5/head")).toBe(s.head);
    git(cwd, "symbolic-ref", "refs/cavvy/pr/5/base", "refs/heads/main");
    await githubApi({ gh: fakeGh(s, { state: "MERGED" }).run }).pr({ cwd, repo: REPO }, 5);
    for (let i = 0; i < 50 && git(cwd, "for-each-ref", "refs/cavvy/"); i++) await Bun.sleep(20);
    expect(git(cwd, "rev-parse", "--verify", "-q", "refs/heads/main")).toBe(main);
});

test("a fetch that fails: GitHub's copy, with Git's reason", async () => {
    const s = setup();
    const cwd = s.clone("project");
    trustFolder(cwd);
    process.env.FAKE_PR_REMOTE = join(s.root, "nowhere.git");
    const d = await githubApi({ gh: fakeGh(s).run }).prDiff({ cwd, repo: REPO }, 5, { head: s.head });
    expect(d).toMatchObject({ source: "github", why: "fetch_failed" });
    expect(d.note).toBeTruthy();
});

test("a head the window has that's gone everywhere: stale", async () => {
    const s = setup();
    const cwd = s.clone("project");
    trustFolder(cwd);
    process.env.FAKE_PR_REMOTE = join(s.root, "nowhere.git");
    const err = await githubApi({ gh: fakeGh(s).run }).prDiff({ cwd, repo: REPO }, 5, { head: "1".repeat(40) }).catch((e) => e);
    expect(err.code).toBe("stale");
});

test("Cavvy's refs go once the pull request is seen merged", async () => {
    const s = setup();
    const cwd = s.clone("project");
    trustFolder(cwd);
    await githubApi({ gh: fakeGh(s).run }).prDiff({ cwd, repo: REPO }, 5, { head: s.head });
    expect(git(cwd, "for-each-ref", "--format=%(refname)", "refs/cavvy/")).toContain("refs/cavvy/pr/5/head");
    const merged = await githubApi({ gh: fakeGh(s, { state: "MERGED" }).run }).pr({ cwd, repo: REPO }, 5);
    expect(merged.state).toBe("merged");
    for (let i = 0; i < 50 && git(cwd, "for-each-ref", "refs/cavvy/"); i++) await Bun.sleep(20);
    expect(git(cwd, "for-each-ref", "refs/cavvy/")).toBe("");
});

test("GitHub's patches: line numbers, a missing newline, large and binary files", () => {
    const h = parsePatch("@@ -1,3 +1,4 @@ title\n a\n-b\n+B\n+c\n d\n\\ No newline at end of file");
    expect(h).toEqual([
        { oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines: [
            { t: "ctx", text: "a", a: 1, b: 1 },
            { t: "del", text: "b", a: 2 },
            { t: "add", text: "B", b: 2 },
            { t: "add", text: "c", b: 3 },
            { t: "ctx", text: "d", a: 3, b: 4 },
        ] },
    ]);
    expect(githubFileOf({ filename: "big.txt", status: "modified", additions: 30000, deletions: 0 })).toMatchObject({ note: "Too large to show here", hunks: [] });
    expect(githubFileOf({ filename: "img.png", status: "added", additions: 0, deletions: 0 })).toMatchObject({ note: "Binary file" });
    expect(githubFileOf({ filename: "new.txt", previous_filename: "old.txt", status: "renamed", additions: 0, deletions: 0 })).toMatchObject({ change: "renamed", from: "old.txt", note: "Contents unchanged" });
});
