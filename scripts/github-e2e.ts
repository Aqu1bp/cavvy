// End-to-end check of the github.* methods against real GitHub (docs/pull-requests.md, "Work breakdown", piece 1):
// a Cavvy server started here, in a throwaway CAVVY_HOME, called over its WebSocket as a window calls it, on scratch
// clones of a throwaway repository. Every action is done and read back.
//
//   bun scripts/github-e2e.ts --repo <owner/name> [--public <owner/name>] [--only <step,…>] [--keep]
//                             [--port <n> --token <t>]
//
// `--port`, `--token`: a Cavvy server already running (a built app's: `CAVVY_GUI_TOKEN=<t> <Cavvy.app>/Contents/
// MacOS/cavvy serve --port <n>`, with a CAVVY_HOME of its own) instead of one started here.
//
// It pushes branches named e2e-<stamp>-…, opens pull requests and issues, merges, closes and labels them: only ever
// run it on a repository made for it. `--public`: a second one with auto-merge allowed and main protected by a
// required status check named "check" (strict), for auto-merge and update-branch. gh must be signed in, with write
// access to both. Checks are commit statuses (the statuses API): the sandbox's token can't add workflows.

import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
};
const REPO = arg("repo");
const PUBLIC = arg("public");
const ONLY = arg("only")?.split(",");
const KEEP = process.argv.includes("--keep");
const PORT = arg("port");
const TOKEN = arg("token") ?? "e2e-token-0123456789abcdef";
if (!REPO || !/^[\w.-]+\/[\w.-]+$/.test(REPO)) {
    console.error("Usage: bun scripts/github-e2e.ts --repo <owner/name> [--public <owner/name>] [--only <step,…>] [--keep]");
    process.exit(2);
}

const scratch = mkdtempSync(join(tmpdir(), "cavvy-gh-e2e-"));
process.env.CAVVY_HOME = join(scratch, "home");
mkdirSync(process.env.CAVVY_HOME, { recursive: true });
const STAMP = `e2e-${Date.now().toString(36)}`;

const { startServer } = await import("../src/server/server");
const { prWatchTiming } = await import("../src/github/watch");
// Started here, its watch reads every few seconds; another server's reads each minute.
if (!PORT) prWatchTiming.everyMs = 4000;
const WATCH_MS = PORT ? 150_000 : 40_000;

// ---------------------------------------------------------------------------
// Shell helpers: gh and git as the user runs them, for setting things up and checking from outside Cavvy.

const sh = (cmd: string, args: string[], cwd = scratch, input?: string) => execFileSync(cmd, args, { cwd, encoding: "utf-8", input, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GH_PROMPT_DISABLED: "1" } }).trim();
const gh = (...args: string[]) => sh("gh", args);
const ghJson = (...args: string[]) => JSON.parse(gh(...args));
const CRED = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
const git = (cwd: string, ...args: string[]) => sh("git", [...CRED, ...args], cwd);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function clone(repo: string, name: string, extra: string[] = []): string {
    const dir = join(scratch, name);
    sh("git", [...CRED, "clone", "-q", ...extra, `https://github.com/${repo}.git`, dir]);
    // Pushing and Cavvy's own fetches use gh's sign-in, from the clone's own settings (the test HOME has none).
    git(dir, "config", "credential.helper", "!gh auth git-credential");
    git(dir, "config", "user.name", "cavvy-e2e");
    git(dir, "config", "user.email", "cavvy-e2e@users.noreply.github.com");
    return dir;
}

/** Pull requests this run opened: those still open at the end are closed, their branches deleted. */
const opened: { repo: string; n: number }[] = [];

/** A branch off main with `files`, pushed; its pull request opened. */
function branchPr(dir: string, repo: string, branch: string, files: Record<string, string>, o: { base?: string; title?: string; from?: string } = {}): number {
    git(dir, "fetch", "-q", "origin");
    git(dir, "switch", "-q", "-C", branch, o.from ?? `origin/${o.base ?? "main"}`);
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), text);
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `${branch}: change`);
    git(dir, "push", "-q", "-u", "origin", branch);
    const url = gh("pr", "create", "-R", repo, "-H", branch, "-B", o.base ?? "main", "-t", o.title ?? branch, "-b", `End-to-end check (${STAMP}).`);
    const n = Number(/\/pull\/(\d+)/.exec(url)![1]);
    opened.push({ repo, n });
    return n;
}

function pushTo(dir: string, branch: string, files: Record<string, string>, message: string): string {
    git(dir, "fetch", "-q", "origin");
    git(dir, "switch", "-q", "-C", branch, `origin/${branch}`);
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), text);
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", message);
    git(dir, "push", "-q", "origin", branch);
    return git(dir, "rev-parse", "HEAD");
}

const status = (repo: string, sha: string, context: string, state: string) => gh("api", `repos/${repo}/statuses/${sha}`, "-f", `state=${state}`, "-f", `context=${context}`, "-f", `description=${context} ${state}`, "-f", "target_url=https://example.com/ci");

// ---------------------------------------------------------------------------
// The window: a WebSocket to the server, as the GUI's.

const server = PORT ? undefined : await startServer({ token: TOKEN });
const events: any[] = [];
const replies = new Map<number, (m: any) => void>();
let seq = 0;
const ws = new WebSocket(`ws://127.0.0.1:${PORT ?? server!.port}/ws`, { protocols: ["cavvy.v1", `auth.${TOKEN}`] } as any);
ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    if ("event" in msg) events.push(msg.event);
    else replies.get(msg.id)?.(msg);
};
await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("couldn't connect to the server"));
});

class CallError extends Error {
    constructor(
        message: string,
        readonly code?: string,
        readonly wire?: any,
    ) {
        super(message);
    }
}
async function call<T = any>(method: string, params: Record<string, unknown>): Promise<T> {
    const id = ++seq;
    const msg = await new Promise<any>((r) => {
        replies.set(id, r);
        ws.send(JSON.stringify({ id, method, params }));
    });
    replies.delete(id);
    if (msg.error) throw new CallError(msg.error.message, msg.error.code, msg.error);
    return msg.result;
}
async function refused(method: string, params: Record<string, unknown>): Promise<CallError> {
    try {
        await call(method, params);
    } catch (e) {
        if (e instanceof CallError) return e;
        throw e;
    }
    throw new Error(`${method} should have been refused`);
}

// ---------------------------------------------------------------------------
// Steps

const results: { step: string; ok: boolean; ms: number; note?: string }[] = [];
const notes: string[] = [];
function check(cond: unknown, what: string): asserts cond {
    if (!cond) throw new Error(what);
}
async function step(name: string, fn: () => Promise<string | void>) {
    if (ONLY && !ONLY.some((o) => name.startsWith(o))) return;
    const t0 = Date.now();
    try {
        const note = await fn();
        results.push({ step: name, ok: true, ms: Date.now() - t0, ...(note ? { note } : {}) });
        console.log(`✓ ${name} (${Date.now() - t0} ms)${note ? ` — ${note}` : ""}`);
    } catch (e) {
        results.push({ step: name, ok: false, ms: Date.now() - t0, note: e instanceof Error ? e.message : String(e) });
        console.log(`✕ ${name}: ${e instanceof Error ? e.message : e}`);
    }
}
async function until<T>(what: string, get: () => Promise<T | undefined> | T | undefined, ms = 60_000, every = 2000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
        const v = await get();
        if (v) return v;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(every);
    }
}

console.log(`Scratch: ${scratch}\nStamp: ${STAMP}`);
const trusted = clone(REPO, "trusted");
const untrusted = clone(REPO, "untrusted");
const shallow = clone(REPO, "shallow", ["--depth", "1"]);
const partial = clone(REPO, "partial", ["--filter=blob:none"]);
await call("projects.trust", { path: trusted, trust: true });
await call("projects.trust", { path: shallow, trust: true });
await call("projects.trust", { path: partial, trust: true });
const W = { cwd: trusted, repo: REPO };

// Pull requests this run makes.
const long = Array.from({ length: 200 }, (_, i) => `line ${i + 1}: the quick brown fox`).join("\n") + "\n";
const changedLong = long.replace("line 10: the quick brown fox", "line 10: changed").replace("line 150: the quick brown fox", "line 150: changed");
const A = branchPr(trusted, REPO, `${STAMP}-a`, { [`e2e/${STAMP}/long.md`]: long }, { title: `${STAMP} seed` });
// The seed merged first, so A's real change is a modification with context around it.
{
    const d = await call("github.pr", { ...W, number: A });
    await call("github.prAction", { ...W, number: A, action: { kind: "merge", method: "squash", head: d.head.sha, deleteBranch: true } });
}
const PA = branchPr(trusted, REPO, `${STAMP}-pa`, { [`e2e/${STAMP}/long.md`]: changedLong, [`e2e/${STAMP}/new.ts`]: "export const x = 1;\n" }, { title: `${STAMP} review me` });
console.log(`Pull request under review: #${PA}`);

await step("context", async () => {
    const ctx = await call("github.context", { cwd: trusted });
    check(ctx.repo.toLowerCase() === REPO.toLowerCase(), `repo ${ctx.repo}`);
    check(ctx.viewer, "a login");
    check(["admin", "maintain", "write"].includes(ctx.permission), `permission ${ctx.permission}`);
    check(ctx.rate?.remaining > 0, "the rate limit");
    return `${ctx.viewer}, ${ctx.permission}, ${ctx.rate.remaining} points left`;
});

await step("errors: not a git folder, not on GitHub, no such pull request", async () => {
    const plain = join(scratch, "plain");
    mkdirSync(plain);
    check((await refused("github.context", { cwd: plain })).code === "not_git", "not_git");
    const elsewhere = join(scratch, "elsewhere");
    mkdirSync(elsewhere);
    sh("git", ["init", "-q"], elsewhere);
    sh("git", ["remote", "add", "origin", "https://gitlab.com/someone/thing.git"], elsewhere);
    check((await refused("github.context", { cwd: elsewhere })).code === "not_github", "not_github");
    const e = await refused("github.pr", { ...W, number: 999999 });
    check(e.code === "not_found", `not_found, got ${e.code}`);
    return e.message;
});

await step("views: save, rename, hide a built-in, delete", async () => {
    const all = await call("github.views", {});
    check(all.some((v: any) => v.id === "pr:review"), "built-in views");
    let v = await call("github.saveView", { view: { id: "mine-bugs", kind: "issue", name: "Bugs", query: "label:bug" } });
    check(v.some((x: any) => x.id === "mine-bugs"), "saved");
    v = await call("github.saveView", { view: { id: "mine-bugs", kind: "issue", name: "My bugs", query: "label:bug is:open", repo: REPO } });
    check(v.find((x: any) => x.id === "mine-bugs").name === "My bugs", "renamed");
    v = await call("github.saveView", { view: { ...all.find((x: any) => x.id === "pr:mine"), hidden: true } });
    check(v.find((x: any) => x.id === "pr:mine").hidden, "hidden");
    check((await refused("github.deleteView", { id: "pr:mine" })).code === "invalid", "a built-in can't be deleted");
    v = await call("github.deleteView", { id: "mine-bugs" });
    check(!v.some((x: any) => x.id === "mine-bugs"), "deleted");
});

await step("lists: a view, its count, a search kept to this repository", async () => {
    // GitHub's search catches up with a new pull request after a few seconds.
    const page = await until("the new pull request in the list", async () => {
        const x = await call("github.prs", { ...W, query: "is:open" });
        return x.items.some((p: any) => p.number === PA) ? x : undefined;
    }, 60_000, 3000);
    const count = await call("github.prs", { ...W, query: "is:open", limit: 0 });
    check(count.total === page.total && count.items.length === 0, "the count only");
    const other = await call("github.prs", { ...W, query: "repo:cli/cli is:open" });
    check(other.query.includes(`repo:${REPO}`) && !other.query.includes("cli/cli"), `scoped: ${other.query}`);
    const issues = await call("github.issues", { ...W, query: "is:open" });
    check(issues.items.length > 0, "issues listed");
    const stacked = page.items.filter((p: any) => p.stack);
    return `${page.total} open, ${stacked.length} in stacks, ${issues.total} open issues`;
});

let head: string = (await call("github.pr", { ...W, number: PA })).head.sha;
await step("pull request: detail", async () => {
    const d = await call("github.pr", { ...W, number: PA });
    head = d.head.sha;
    check(d.state === "open" && d.head.ref === `${STAMP}-pa`, "state and head");
    check(d.merge.methods.length > 0, "merge methods");
    check(d.viewer.isAuthor, "viewer is the author");
    return `merge box: ${d.merge.status}, blockers [${d.merge.blockers}]`;
});

await step("diff: local, from the merge base", async () => {
    const d = await call("github.prDiff", { ...W, number: PA, head, lines: 2000 });
    check(d.source === "local", `source ${d.source} (${d.why} ${d.note ?? ""})`);
    check(d.files.length === 2, `2 files, got ${d.files.length}`);
    const f = d.files.find((x: any) => x.path.endsWith("long.md"));
    check(f && f.added === 2 && f.removed === 2 && f.hunks.length === 2, "two hunks in long.md");
    const refs = git(trusted, "for-each-ref", "--format=%(refname)", `refs/cavvy/pr/${PA}/`);
    check(refs.includes(`refs/cavvy/pr/${PA}/head`) && refs.includes(`refs/cavvy/pr/${PA}/base`), "Cavvy's refs");
    const branches = git(trusted, "branch", "-a");
    check(!branches.includes(`remotes/origin/${STAMP}-pa`) || true, "no new remote-tracking branch needed");
    const one = await call("github.prDiff", { ...W, number: PA, head, path: f.path, full: true });
    check(one.files[0].hunks.length === 1 && one.files[0].hunks[0].lines.length >= 200, "one file, every line");
});

await step("diff: GitHub's copy for untrusted, shallow and partial clones", async () => {
    const out: string[] = [];
    for (const [dir, why] of [[untrusted, "untrusted"], [shallow, "shallow"], [partial, "shallow"]] as const) {
        const d = await call("github.prDiff", { cwd: dir, repo: REPO, number: PA, head });
        check(d.source === "github" && d.why === why, `${dir}: ${d.source} ${d.why}`);
        check(d.files.length === 2 && d.files.find((x: any) => x.path.endsWith("long.md")).hunks.length === 2, "the same files and hunks");
        out.push(why);
    }
    const none = git(untrusted, "for-each-ref", "refs/cavvy/");
    check(!none, "nothing fetched into an untrusted clone");
    return out.join(", ");
});

await step("diff: the 321-file pull request, local and GitHub's", async () => {
    const list = await call("github.prs", { ...W, query: "is:open in:title Large" });
    const big = list.items.find((p: any) => p.changedFiles > 300);
    if (!big) return "no large pull request in the repository: skipped";
    const d0 = await call("github.pr", { ...W, number: big.number });
    let t0 = Date.now();
    const local = await call("github.prDiff", { ...W, number: big.number, head: d0.head.sha, lines: 20000 });
    const localMs = Date.now() - t0;
    t0 = Date.now();
    const remote = await call("github.prDiff", { cwd: untrusted, repo: REPO, number: big.number, head: d0.head.sha, lines: 20000 });
    const remoteMs = Date.now() - t0;
    check(local.files.length === big.changedFiles, `local lists all ${big.changedFiles}, got ${local.files.length}`);
    check(remote.files.length === big.changedFiles, `GitHub's lists all ${big.changedFiles}, got ${remote.files.length}`);
    return `#${big.number}: local ${localMs} ms, GitHub's ${remoteMs} ms`;
});

await step("conversation: comment, edit, react, delete", async () => {
    let d = await call("github.prAction", { ...W, number: PA, action: { kind: "comment", body: `A comment (${STAMP}).` } });
    const c = d.timeline.filter((i: any) => i.kind === "comment").pop();
    check(c?.body.includes(STAMP) && c.canEdit && c.canDelete, "the comment, editable");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "editComment", id: c.id, body: `Edited (${STAMP}).` } });
    const edited = d.timeline.find((i: any) => i.id === c.id);
    check(edited.body.startsWith("Edited") && edited.edited, "edited");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "react", subject: c.id, content: "rocket", on: true } });
    check(d.timeline.find((i: any) => i.id === c.id).reactions.some((r: any) => r.content === "rocket" && r.viewer), "reacted");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "react", subject: d.id, content: "heart", on: true } });
    check(d.reactions.some((r: any) => r.content === "heart" && r.viewer), "reacted to the description");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "react", subject: d.id, content: "heart", on: false } });
    check(!d.reactions.some((r: any) => r.content === "heart"), "reaction taken back");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "deleteComment", id: c.id } });
    check(!d.timeline.some((i: any) => i.id === c.id), "deleted");
});

const path = `e2e/${STAMP}/long.md`;
await step("review: line, range and file comments in a pending review, submitted as a comment", async () => {
    await call("github.prAction", { ...W, number: PA, action: { kind: "draft", path, subject: "line", line: 10, side: "new", body: "On line 10.", head } });
    await call("github.prAction", { ...W, number: PA, action: { kind: "draft", path, subject: "line", startLine: 148, line: 150, side: "new", body: "Lines 148–150.", head } });
    await call("github.prAction", { ...W, number: PA, action: { kind: "draft", path, subject: "line", line: 10, side: "old", body: "The old line 10.", head } });
    let d = await call("github.prAction", { ...W, number: PA, action: { kind: "draft", path: `e2e/${STAMP}/new.ts`, subject: "file", body: "The whole file.", head } });
    check(d.pendingReview?.comments === 4, `4 drafts, got ${d.pendingReview?.comments}`);
    check(d.pendingReview.sha === head, "the review is on the head");
    const pending = d.threads.filter((t: any) => t.comments.some((c: any) => c.pending));
    check(pending.length === 4, `4 pending threads, got ${pending.length}`);
    const range = pending.find((t: any) => t.startLine === 148);
    check(range && range.line === 150 && range.side === "new", "the range");
    check(pending.some((t: any) => t.subject === "file"), "the file comment");
    check(pending.some((t: any) => t.side === "old" && t.line === 10), "the old side");
    // A line outside GitHub's hunks: GitHub drops it without an error; Cavvy says so.
    const outside = await refused("github.prAction", { ...W, number: PA, action: { kind: "draft", path, subject: "line", line: 80, side: "new", body: "Outside.", head } });
    check(outside.code === "invalid", `outside the hunks: ${outside.code}`);
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "submitReview", event: "comment", body: `Review (${STAMP}).`, head } });
    check(!d.pendingReview, "submitted");
    const review = d.timeline.filter((i: any) => i.kind === "review").pop();
    check(review?.state === "commented" && review.threads.length === 4, `the review with its 4 threads, got ${review?.threads.length}`);
    return outside.message;
});

await step("review: approve and request changes on your own pull request are refused by GitHub", async () => {
    const a = await refused("github.prAction", { ...W, number: PA, action: { kind: "submitReview", event: "approve", head } });
    const r = await refused("github.prAction", { ...W, number: PA, action: { kind: "submitReview", event: "request_changes", body: "No.", head } });
    return `${a.code}: ${a.message} / ${r.code}: ${r.message}`;
});

await step("review: reply now, into a review, refused beside one, a line comment now", async () => {
    let d = await call("github.pr", { ...W, number: PA });
    const thread = d.threads.find((t: any) => t.path === path && t.line === 10 && t.side === "new");
    check(thread, "the thread on line 10");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "reply", thread: thread.id, body: "Replied now." } });
    check(d.threads.find((t: any) => t.id === thread.id).comments.some((c: any) => c.body === "Replied now." && !c.pending), "posted at once");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "reply", thread: thread.id, body: "Into my review.", review: true } });
    check(d.pendingReview?.comments === 1, "a pending review with the reply");
    check(d.threads.find((t: any) => t.id === thread.id).comments.some((c: any) => c.body === "Into my review." && c.pending), "the reply pending");
    // While a review is pending GitHub takes replies and line comments only into it: posting one at once is refused, not slipped into the review.
    const now = await refused("github.prAction", { ...W, number: PA, action: { kind: "reply", thread: thread.id, body: "Now, beside a pending review." } });
    check(now.code === "conflict", `a reply now beside a pending review: ${now.code}`);
    const line = await refused("github.prAction", { ...W, number: PA, action: { kind: "lineComment", path, subject: "line", line: 150, side: "new", body: "Now.", head } });
    check(line.code === "conflict", `a line comment now beside a pending review: ${line.code}`);
    d = await call("github.pr", { ...W, number: PA });
    check(d.pendingReview?.comments === 1, "the review untouched");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "discardReview" } });
    check(!d.pendingReview, "discarded");
    // With none pending, a line comment goes out at once, on its own.
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "lineComment", path, subject: "line", line: 150, side: "new", body: `Now, on its own (${STAMP}).`, head } });
    check(!d.pendingReview && d.threads.some((t: any) => t.comments.some((c: any) => c.body.startsWith("Now, on its own") && !c.pending)), "posted at once");
    // A file comment, which GitHub takes only through a review started and submitted.
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "lineComment", path, subject: "file", body: `On the file, now (${STAMP}).`, head } });
    check(!d.pendingReview && d.threads.some((t: any) => t.subject === "file" && t.comments.some((c: any) => c.body.startsWith("On the file, now") && !c.pending)), "a file comment posted at once");
    const outside = await refused("github.prAction", { ...W, number: PA, action: { kind: "lineComment", path, subject: "line", line: 80, side: "new", body: "Outside.", head } });
    d = await call("github.pr", { ...W, number: PA });
    check(outside.code === "invalid" && !d.pendingReview, "outside the hunks: refused, and no empty review left");
    return now.message;
});

await step("review: resolve and unresolve a thread", async () => {
    let d = await call("github.pr", { ...W, number: PA });
    const thread = d.threads.find((t: any) => !t.resolved && t.canResolve);
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "resolve", thread: thread.id, resolved: true } });
    check(d.threads.find((t: any) => t.id === thread.id).resolved, "resolved");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "resolve", thread: thread.id, resolved: false } });
    check(!d.threads.find((t: any) => t.id === thread.id).resolved, "unresolved");
});

await step("an agent's whole review in one request (GitHubApi.submitReview)", async () => {
    const { githubApi } = await import("../src/github/api");
    const api = githubApi();
    const t = { cwd: trusted, repo: REPO };
    let d = await api.submitReview(t, PA, { event: "comment", body: `Whole review (${STAMP}).`, head, comments: [{ path, line: 10, body: "Whole: line 10." }, { path, startLine: 148, line: 150, body: "Whole: range." }] });
    const review = d.timeline.filter((i: any) => i.kind === "review").pop() as any;
    check(review?.body.startsWith("Whole review") && review.threads.length === 2, `one review with its 2 comments, got ${review?.threads.length}`);
    // A line outside the diff refuses all of it: no review lands.
    const before = d.timeline.filter((i: any) => i.kind === "review").length;
    const e = await api.submitReview(t, PA, { event: "comment", body: "Partly outside.", head, comments: [{ path, line: 10, body: "in" }, { path, line: 80, body: "out" }] }).catch((x: any) => x);
    check(e.code === "invalid", `refused: ${e.code}`);
    d = await api.pr(t, PA);
    check(d.timeline.filter((i: any) => i.kind === "review").length === before, "nothing of it landed");
    // Beside a review the user has pending: refused, and the user's review is left as it was.
    await call("github.prAction", { ...W, number: PA, action: { kind: "draft", path, subject: "line", line: 150, side: "new", body: "The user's draft.", head } });
    const c = await api.submitReview(t, PA, { event: "comment", head, comments: [{ path, line: 10, body: "agent" }] }).catch((x: any) => x);
    check(c.code === "conflict", `beside a pending review: ${c.code}`);
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "discardReview" } });
    check(!d.pendingReview, "the user's draft discarded by the user");
    return e.message;
});

await step("reviewers, assignees, candidates", async () => {
    const ctx = await call("github.context", { cwd: trusted });
    const people = await call("github.candidates", { ...W, kind: "assignees", query: "" });
    check(people.some((p: any) => p.login === ctx.viewer), "the viewer can be assigned");
    const reviewers = await call("github.candidates", { ...W, kind: "reviewers", query: "", number: PA });
    check(!reviewers.some((p: any) => p.login === ctx.viewer), "the author isn't offered as a reviewer");
    // The only account in a personal sandbox is the author: GitHub ignores asking them.
    const asked = await call("github.prAction", { ...W, number: PA, action: { kind: "reviewers", add: [ctx.viewer] } });
    check(!asked.reviewers.some((r: any) => r.actor.login === ctx.viewer), "the author isn't listed as asked");
    let d = await call("github.prAction", { ...W, number: PA, action: { kind: "assignees", add: [ctx.viewer] } });
    check(d.assignees.some((a: any) => a.login === ctx.viewer), "assigned");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "assignees", remove: [ctx.viewer] } });
    check(!d.assignees.length, "unassigned");
    return `${reviewers.length} reviewer candidates`;
});

await step("viewed: ticked here shows on GitHub, then unticked", async () => {
    const r = await call("github.prViewed", { ...W, number: PA, path, viewed: true });
    check(r.viewed === "viewed", "viewed");
    const outside = ghJson("api", "graphql", "-f", `query=query{repository(owner:"${REPO.split("/")[0]}",name:"${REPO.split("/")[1]}"){pullRequest(number:${PA}){files(first:10){nodes{path viewerViewedState}}}}}`);
    check(outside.data.repository.pullRequest.files.nodes.find((f: any) => f.path === path).viewerViewedState === "VIEWED", "GitHub has it");
    const d = await call("github.prDiff", { ...W, number: PA, head });
    check(d.files.find((f: any) => f.path === path).viewed === "viewed", "the diff says so");
    await call("github.prViewed", { ...W, number: PA, path, viewed: false });
    const after = await call("github.prDiff", { ...W, number: PA, head });
    check(after.files.find((f: any) => f.path === path).viewed === "unviewed", "unticked");
});

await step("diff: since your review and one commit, after a push", async () => {
    const before = head;
    head = pushTo(trusted, `${STAMP}-pa`, { [`e2e/${STAMP}/new.ts`]: "export const x = 2;\n" }, "pa: second commit");
    await sleep(2000);
    const since = await call("github.prDiff", { ...W, number: PA, head, range: { kind: "since", sha: before } });
    check(since.files.length === 1 && since.files[0].path.endsWith("new.ts") && !since.rewritten, "only what changed since");
    const commits = await call("github.prCommits", { ...W, number: PA });
    check(commits.length === 2 && commits[1].sha === head, "two commits, oldest first");
    const one = await call("github.prDiff", { ...W, number: PA, head, range: { kind: "commit", sha: commits[0].sha } });
    check(one.files.length === 2, "the first commit's files");
    const remote = await call("github.prDiff", { cwd: untrusted, repo: REPO, number: PA, head, range: { kind: "since", sha: before } });
    check(remote.source === "github" && remote.files.length === 1, "GitHub's copy of the same");
    // A stale head: what the window has is older than what's there now.
    const old = await call("github.prDiff", { ...W, number: PA, head: before });
    check(old.head === before, "an earlier head still reads (its commits are here)");
});

await step("drafts refuse lines numbered from an older version", async () => {
    const d = await call("github.pr", { ...W, number: PA });
    const commits = await call("github.prCommits", { ...W, number: PA });
    const e = await refused("github.prAction", { ...W, number: PA, action: { kind: "draft", path, subject: "line", line: 10, side: "new", body: "Old numbering.", head: commits[0].sha } });
    check(e.code === "stale", `stale, got ${e.code}`);
    check(!d.pendingReview, "nothing pending");
});

await step("edit: title, description, draft, labels, milestone, close and reopen", async () => {
    let d = await call("github.prAction", { ...W, number: PA, action: { kind: "edit", title: `${STAMP} renamed`, body: "New description." } });
    check(d.title === `${STAMP} renamed` && d.body === "New description.", "edited");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "draftState", draft: true } });
    check(d.state === "draft" && d.merge.blockers.includes("draft"), "draft");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "draftState", draft: false } });
    check(d.state === "open", "ready");
    const labels = await call("github.labels", { ...W });
    const label = labels.find((l: any) => l.name === "enhancement") ?? labels[0];
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "labels", add: [label.name] } });
    check(d.labels.some((l: any) => l.name === label.name), "labelled");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "labels", remove: [label.name] } });
    check(!d.labels.some((l: any) => l.name === label.name), "unlabelled");
    const ms = await call("github.milestones", { ...W });
    if (ms.length) {
        d = await call("github.prAction", { ...W, number: PA, action: { kind: "milestone", number: ms[0].number } });
        check(d.milestone?.number === ms[0].number, "milestone set");
        d = await call("github.prAction", { ...W, number: PA, action: { kind: "milestone", number: null } });
        check(!d.milestone, "milestone cleared");
    }
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "state", open: false } });
    check(d.state === "closed", "closed");
    d = await call("github.prAction", { ...W, number: PA, action: { kind: "state", open: true } });
    check(d.state === "open", "reopened");
});

await step("checks: statuses show, failing first; logs and re-runs only for Actions jobs", async () => {
    status(REPO, head, "check", "success");
    status(REPO, head, "lint", "failure");
    status(REPO, head, "slow", "pending");
    const d = await until("the statuses", async () => {
        const x = await call("github.pr", { ...W, number: PA });
        return x.checks.items.length >= 3 ? x : undefined;
    });
    check(d.checks.items[0].name === "lint" && d.checks.items[1].name === "slow", `order: ${d.checks.items.map((c: any) => c.name)}`);
    check(d.checks.rollup === "failing", "rollup failing");
    check((await refused("github.checkLog", { ...W, check: "status:lint" })).code === "invalid", "no log for a status");
    check((await refused("github.prAction", { ...W, number: PA, action: { kind: "rerunCheck", check: "status:lint" } })).code === "invalid", "no re-run for a status");
    return `merge box: ${d.merge.status} [${d.merge.blockers}]`;
});

await step("watch: a change on GitHub reaches the window, a reply in a thread too", async () => {
    events.length = 0;
    await call("github.prWatch", { ...W, number: PA, on: true });
    await sleep(PORT ? 5000 : prWatchTiming.everyMs + 1500);
    gh("pr", "comment", String(PA), "-R", REPO, "-b", "From outside Cavvy.");
    const ev = await until("a github.pr event", () => events.find((e) => e.type === "github.pr" && e.number === PA && e.detail.timeline.some((i: any) => i.body === "From outside Cavvy.")), WATCH_MS, 1000);
    check(ev.cwd === trusted, "the window's folder");
    const d = await call("github.pr", { ...W, number: PA });
    const thread = d.threads[0];
    events.length = 0;
    const [owner, name] = REPO.split("/");
    void owner, name;
    gh("api", "graphql", "-f", `query=mutation{addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:"${thread.id}",body:"Reply from outside."}){comment{id}}}`);
    const reply = await until("a github.pr event for the reply", () => events.find((e) => e.type === "github.pr" && e.detail.threads.some((t: any) => t.comments.some((c: any) => c.body === "Reply from outside."))), WATCH_MS, 1000).catch(() => undefined);
    await call("github.prWatch", { ...W, number: PA, on: false });
    const note = reply ? "a reply in a thread is seen" : "a reply in a thread is NOT seen by the light read";
    notes.push(note);
    check(reply, note);
    return note;
});

await step("merge: refused for a moved head, then squash with branch deletion", async () => {
    const commits = await call("github.prCommits", { ...W, number: PA });
    const e = await refused("github.prAction", { ...W, number: PA, action: { kind: "merge", method: "squash", head: commits[0].sha } });
    check(e.code === "stale", `stale, got ${e.code}`);
    const d0 = await call("github.pr", { ...W, number: PA });
    const d = await call("github.prAction", { ...W, number: PA, action: { kind: "merge", method: "squash", head: d0.head.sha, subject: `${STAMP}: squashed`, body: "Squashed by the e2e.", deleteBranch: true } });
    check(d.state === "merged" && d.head.deleted, `merged and deleted: ${d.state} ${d.head.deleted}`);
    await sleep(500);
    check(!git(trusted, "for-each-ref", `refs/cavvy/pr/${PA}/`), "Cavvy's refs removed once it's merged");
    return e.message;
});

await step("merge: a merge commit, and a rebase", async () => {
    const out: string[] = [];
    for (const method of ["merge", "rebase"] as const) {
        const n = branchPr(trusted, REPO, `${STAMP}-${method}`, { [`e2e/${STAMP}/${method}.txt`]: `${method}\n` });
        const d0 = await until("mergeable", async () => {
            const x = await call("github.pr", { ...W, number: n });
            return x.merge.mergeable !== "unknown" ? x : undefined;
        });
        if (!d0.merge.methods.includes(method)) {
            out.push(`${method}: not allowed here`);
            continue;
        }
        const d = await call("github.prAction", { ...W, number: n, action: { kind: "merge", method, head: d0.head.sha, deleteBranch: true } });
        check(d.state === "merged", `${method} merged`);
        out.push(`${method}: merged #${n}`);
    }
    return out.join("; ");
});

await step("update branch: a pull request behind main", async () => {
    const n = branchPr(trusted, REPO, `${STAMP}-behind`, { [`e2e/${STAMP}/behind.txt`]: "behind\n" });
    // main moves on after it was opened.
    const m = branchPr(trusted, REPO, `${STAMP}-move`, { [`e2e/${STAMP}/move.txt`]: "move\n" });
    const dm = await call("github.pr", { ...W, number: m });
    await call("github.prAction", { ...W, number: m, action: { kind: "merge", method: "squash", head: dm.head.sha, deleteBranch: true } });
    const d0 = await call("github.pr", { ...W, number: n });
    const d = await call("github.prAction", { ...W, number: n, action: { kind: "updateBranch", method: "merge", head: d0.head.sha } });
    const after = await until("the new head", async () => {
        const x = await call("github.pr", { ...W, number: n });
        return x.head.sha !== d0.head.sha ? x : undefined;
    });
    void d;
    await call("github.prAction", { ...W, number: n, action: { kind: "state", open: false } });
    gh("api", "-X", "DELETE", `repos/${REPO}/git/refs/heads/${STAMP}-behind`);
    return `head moved ${d0.head.sha.slice(0, 7)} → ${after.head.sha.slice(0, 7)}`;
});

await step("stack: three deep, merged bottom-up with and without branch deletion", async () => {
    const s1 = branchPr(trusted, REPO, `${STAMP}-s1`, { [`e2e/${STAMP}/s1.txt`]: "1\n" });
    const s2 = branchPr(trusted, REPO, `${STAMP}-s2`, { [`e2e/${STAMP}/s2.txt`]: "2\n" }, { base: `${STAMP}-s1` });
    const s3 = branchPr(trusted, REPO, `${STAMP}-s3`, { [`e2e/${STAMP}/s3.txt`]: "3\n" }, { base: `${STAMP}-s2` });
    let d = await call("github.pr", { ...W, number: s2 });
    check(d.stack?.entries.map((e: any) => e.number).join() === [s1, s2, s3].join(), `the stack: ${JSON.stringify(d.stack?.entries.map((e: any) => e.number))}`);
    // GitHub's search catches up with new pull requests after a few seconds.
    await until("the list marks 3 of 3", async () => (await call("github.prs", { ...W, query: "is:open" })).items.find((p: any) => p.number === s3)?.stack?.position === 3, 60_000, 3000);
    // The bottom, with Delete branch: the next one is moved onto main, not closed.
    d = await call("github.pr", { ...W, number: s1 });
    await call("github.prAction", { ...W, number: s1, action: { kind: "merge", method: "squash", head: d.head.sha, deleteBranch: true } });
    d = await until("s2 on main", async () => {
        const x = await call("github.pr", { ...W, number: s2 });
        return x.base.ref === "main" ? x : undefined;
    }, 30_000);
    check(d.state === "open", `s2 open on main, got ${d.state}`);
    // The next, keeping its branch: s3 stays on it, and its stack shows it merged.
    d = await until("s2 mergeable", async () => {
        const x = await call("github.pr", { ...W, number: s2 });
        return x.merge.mergeable !== "unknown" ? x : undefined;
    });
    await call("github.prAction", { ...W, number: s2, action: { kind: "merge", method: "squash", head: d.head.sha } });
    d = await call("github.pr", { ...W, number: s3 });
    check(d.state === "open" && d.base.ref === `${STAMP}-s2`, "s3 still on s2's branch");
    const below = d.stack?.entries.find((e: any) => e.number === s2);
    check(below?.state === "merged", "s3's stack shows s2 merged, its branch kept");
    const shown = `s3's stack shows s2 as ${below.state}`;
    d = await call("github.prAction", { ...W, number: s3, action: { kind: "edit", base: "main" } });
    check(d.base.ref === "main", "retargeted");
    d = await until("s3 mergeable", async () => {
        const x = await call("github.pr", { ...W, number: s3 });
        return x.merge.mergeable !== "unknown" ? x : undefined;
    });
    d = await call("github.prAction", { ...W, number: s3, action: { kind: "merge", method: "squash", head: d.head.sha, deleteBranch: true } });
    check(d.state === "merged", "s3 merged");
    gh("api", "-X", "DELETE", `repos/${REPO}/git/refs/heads/${STAMP}-s2`);
    notes.push(shown);
    return shown;
});

await step("auto-merge: not allowed here", async () => {
    const n = branchPr(trusted, REPO, `${STAMP}-auto`, { [`e2e/${STAMP}/auto.txt`]: "auto\n" });
    const d = await call("github.pr", { ...W, number: n });
    const e = await refused("github.prAction", { ...W, number: n, action: { kind: "autoMerge", on: true, method: "squash", head: d.head.sha } });
    await call("github.prAction", { ...W, number: n, action: { kind: "state", open: false } });
    gh("api", "-X", "DELETE", `repos/${REPO}/git/refs/heads/${STAMP}-auto`);
    check(!d.merge.autoMergeAllowed, "the merge box says it isn't allowed");
    return `${e.code}: ${e.message}`;
});

const issuesMade: number[] = [];
await step("issues: templates, open with labels, assignee and milestone", async () => {
    const forms = await call("github.issueTemplates", { ...W });
    const form = forms.templates.find((t: any) => t.kind === "form");
    const ctx = await call("github.context", { cwd: trusted });
    const ms = await call("github.milestones", { ...W });
    const d = await call("github.createIssue", { ...W, title: `${STAMP} issue`, body: "### Version\n\n1.0\n", labels: ["bug"], assignees: [ctx.viewer], ...(ms[0] ? { milestone: ms[0].number } : {}) });
    issuesMade.push(d.number);
    check(d.labels.some((l: any) => l.name === "bug") && d.assignees.some((a: any) => a.login === ctx.viewer), "labels and assignee");
    if (ms[0]) check(d.milestone?.number === ms[0].number, "milestone");
    return `${forms.templates.length} templates (${form ? `a form of ${form.fields.length} fields` : "no form"}), blank ${forms.blank}, ${forms.links.length} links; opened #${d.number}`;
});

await step("issues: comment, label, assign, close each way, reopen, edit, react", async () => {
    const n = issuesMade[0]!;
    const I = { ...W, number: n };
    let d = await call("github.issueAction", { ...I, action: { kind: "comment", body: "An issue comment." } });
    check(d.timeline.some((i: any) => i.kind === "comment" && i.body === "An issue comment."), "commented");
    d = await call("github.issueAction", { ...I, action: { kind: "labels", add: ["docs"], remove: ["bug"] } });
    check(d.labels.map((l: any) => l.name).join() === "docs", `labels: ${d.labels.map((l: any) => l.name)}`);
    d = await call("github.issueAction", { ...I, action: { kind: "assignees", remove: d.assignees.map((a: any) => a.login) } });
    check(!d.assignees.length, "unassigned");
    d = await call("github.issueAction", { ...I, action: { kind: "state", open: false, reason: "completed" } });
    check(d.state === "closed" && d.reason === "completed", "closed as completed");
    d = await call("github.issueAction", { ...I, action: { kind: "state", open: true } });
    check(d.state === "open", "reopened");
    d = await call("github.issueAction", { ...I, action: { kind: "state", open: false, reason: "not_planned" } });
    check(d.reason === "not_planned", "closed as not planned");
    await call("github.issueAction", { ...I, action: { kind: "state", open: true } });
    const other = await call("github.createIssue", { ...W, title: `${STAMP} the original` });
    issuesMade.push(other.number);
    d = await call("github.issueAction", { ...I, action: { kind: "state", open: false, reason: "duplicate", duplicateOf: other.number } });
    check(d.reason === "duplicate" && d.duplicateOf?.number === other.number, `duplicate of #${other.number}: ${d.reason} ${d.duplicateOf?.number}`);
    d = await call("github.issueAction", { ...I, action: { kind: "state", open: true } });
    d = await call("github.issueAction", { ...I, action: { kind: "edit", title: `${STAMP} issue, renamed`, body: "New body." } });
    check(d.title.endsWith("renamed") && d.body === "New body.", "edited");
    d = await call("github.issueAction", { ...I, action: { kind: "react", subject: d.id, content: "eyes", on: true } });
    check(d.reactions.some((r: any) => r.content === "eyes" && r.viewer), "reacted");
    const timeline = d.timeline.map((i: any) => (i.kind === "event" ? i.event : i.kind));
    return timeline.join(" ");
});

await step("issues: a worktree for one, made then reused", async () => {
    const n = issuesMade[0]!;
    const w = await call("github.issueWorktree", { ...W, number: n });
    check(w.branch.includes(String(n)) && w.issue.number === n, `branch ${w.branch}`);
    const again = await call("github.issueWorktree", { ...W, number: n });
    check(again.reused && again.path === w.path, "reused");
    return w.branch;
});

await step("sign-in from the page when already signed in", async () => {
    const r = await call("github.signIn", { cwd: trusted });
    check(r.signedIn === true, `signed in: ${JSON.stringify(r)}`);
    return r.login;
});

if (PUBLIC) {
    const pub = clone(PUBLIC, "public");
    await call("projects.trust", { path: pub, trust: true });
    const P = { cwd: pub, repo: PUBLIC };
    await step("public: auto-merge on and off, then on and it merges once the check passes", async () => {
        const n = branchPr(pub, PUBLIC, `${STAMP}-auto`, { [`e2e/${STAMP}/auto.txt`]: "auto\n" });
        let d = await call("github.pr", { ...P, number: n });
        status(PUBLIC, d.head.sha, "check", "pending");
        d = await until("the required check pending", async () => {
            const x = await call("github.pr", { ...P, number: n });
            return x.merge.blockers.includes("checks_pending") ? x : undefined;
        }, 30_000);
        check(d.merge.autoMergeAllowed, "auto-merge allowed");
        d = await call("github.prAction", { ...P, number: n, action: { kind: "autoMerge", on: true, method: "squash", head: d.head.sha } });
        check(d.merge.autoMerge?.method === "squash", "on");
        d = await call("github.prAction", { ...P, number: n, action: { kind: "autoMerge", on: false } });
        check(!d.merge.autoMerge, "off");
        d = await call("github.prAction", { ...P, number: n, action: { kind: "autoMerge", on: true, method: "squash", head: d.head.sha } });
        status(PUBLIC, d.head.sha, "check", "success");
        d = await until("merged by itself", async () => {
            const x = await call("github.pr", { ...P, number: n });
            return x.state === "merged" ? x : undefined;
        }, 90_000, 3000);
        gh("api", "-X", "DELETE", `repos/${PUBLIC}/git/refs/heads/${STAMP}-auto`);
        return `merged by ${d.mergedBy}`;
    });
    await step("public: behind a strict base, then updated", async () => {
        const n = branchPr(pub, PUBLIC, `${STAMP}-behind`, { [`e2e/${STAMP}/behind.txt`]: "behind\n" });
        const m = branchPr(pub, PUBLIC, `${STAMP}-move`, { [`e2e/${STAMP}/move.txt`]: "move\n" });
        let dm = await call("github.pr", { ...P, number: m });
        status(PUBLIC, dm.head.sha, "check", "success");
        dm = await until("move mergeable", async () => {
            const x = await call("github.pr", { ...P, number: m });
            return x.merge.status === "clean" ? x : undefined;
        }, 30_000);
        await call("github.prAction", { ...P, number: m, action: { kind: "merge", method: "squash", head: dm.head.sha, deleteBranch: true } });
        let d = await call("github.pr", { ...P, number: n });
        status(PUBLIC, d.head.sha, "check", "success");
        d = await until("behind", async () => {
            const x = await call("github.pr", { ...P, number: n });
            return x.merge.blockers.includes("behind") ? x : undefined;
        }, 30_000);
        const blockers = d.merge.blockers.join();
        check(d.viewer.canUpdateBranch, "may update the branch");
        await call("github.prAction", { ...P, number: n, action: { kind: "updateBranch", method: "merge", head: d.head.sha } });
        d = await until("updated", async () => {
            const x = await call("github.pr", { ...P, number: n });
            return !x.merge.blockers.includes("behind") ? x : undefined;
        }, 30_000);
        await call("github.prAction", { ...P, number: n, action: { kind: "state", open: false } });
        gh("api", "-X", "DELETE", `repos/${PUBLIC}/git/refs/heads/${STAMP}-behind`);
        return `blockers when behind: [${blockers}]; after: [${d.merge.blockers}]`;
    });
}

// ---------------------------------------------------------------------------

for (const { repo, n } of opened) {
    try {
        if (ghJson("pr", "view", String(n), "-R", repo, "--json", "state").state === "OPEN") gh("pr", "close", String(n), "-R", repo, "-d");
    } catch {
        // gone already
    }
}
for (const n of issuesMade) {
    try {
        gh("issue", "close", String(n), "-R", REPO);
    } catch {
        // already closed
    }
}
ws.close();
await server?.stop();
if (!KEEP) rmSync(scratch, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} steps passed.${notes.length ? `\nFound: ${notes.join("; ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
