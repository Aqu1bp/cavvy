// A project from a Git URL (docs/starting-sessions.md, "From a Git URL"): what's taken for one, where it goes, and that
// a clone is there whole or not at all, replaces nothing, runs nothing and isn't trusted. Repositories are served on
// this machine only.

import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { hostname, tmpdir } from "os";
import { basename, dirname, join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
setDefaultTimeout(60_000);

const iso = isolate();
const saved = { ...process.env };
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) delete process.env[key];
const base = realpathSync(tempDir("clone-test-"));
const globalConfig = join(base, "gitconfig");
Object.assign(process.env, { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" });

const { besideLastUsed, GitClones, cloneSource, cloneStep, cloneTiming, sameRepositoryUrl } = await import("../src/server/git-clone");
const { Engine } = await import("../src/server/engine");
const { isTrusted, trustedByUser, trustFolder, trustIsOwn } = await import("../src/config/trust");
const { chatsRoot } = await import("../src/config/paths");
const { tildePath } = await import("../src/util/files");
import type { ProjectInfo, ServerEvent, SessionSnapshot } from "../src/server/protocol";

const realGit = Bun.which("git")!;
const realPath = process.env.PATH!;
function git(cwd: string, ...args: string[]) {
    const r = Bun.spawnSync([realGit, ...args], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
}

// ---------------------------------------------------------------------------
// A Git server. /<name>.git over git's plain file protocol, /smart/<name>.git over the one real hosts speak; /stall/…
// never sends the objects, /denied/… asks for a password, and "secret" as one opens /locked/….

const served = join(base, "served");
mkdirSync(served);
let asked: string[] = [];
const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
        const url = new URL(req.url);
        asked.push(url.pathname);
        const [, kind, ...rest] = url.pathname.split("/");
        if (kind === "denied" || (kind === "locked" && req.headers.get("authorization") !== `Basic ${btoa("me:secret-token-1234")}`)) {
            return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="x"' } });
        }
        if (kind === "broken") return new Response("", { status: 500 });
        if (kind !== "smart" && kind !== "stall") {
            const file = Bun.file(join(served, ...(kind === "locked" ? rest : [kind!, ...rest])));
            return (await file.exists()) ? new Response(file) : new Response("", { status: 404 });
        }
        const repo = join(served, rest[0]!);
        const pack = [realGit, "upload-pack", "--stateless-rpc"];
        if (url.pathname.endsWith("/info/refs")) {
            const refs = Bun.spawnSync([...pack, "--advertise-refs", repo], { env: process.env }).stdout;
            return new Response(Buffer.concat([Buffer.from("001e# service=git-upload-pack\n0000"), refs]), { headers: { "Content-Type": "application/x-git-upload-pack-advertisement" } });
        }
        const headers = { "Content-Type": "application/x-git-upload-pack-result" };
        const body = Buffer.from(await req.arrayBuffer());
        // The first bytes of an answer, and then nothing.
        if (kind === "stall") return new Response(new ReadableStream({ start: (c) => c.enqueue(Buffer.from("0008NAK\n")) }), { headers });
        return new Response(Bun.spawnSync([...pack, repo], { stdin: body, env: process.env }).stdout, { headers });
    },
});
const at = (path: string) => `http://127.0.0.1:${server.port}/${path}`;

let n = 0;
function repository(name: string, files: Record<string, string> = { "README.md": "hello\n" }) {
    const bare = join(served, `${name}.git`);
    git(base, "init", "-q", "--bare", "-b", "main", bare);
    if (Object.keys(files).length) {
        const seed = join(base, `seed-${n++}`);
        git(base, "init", "-q", "-b", "main", seed);
        for (const [f, text] of Object.entries(files)) {
            mkdirSync(dirname(join(seed, f)), { recursive: true });
            writeFileSync(join(seed, f), text, { mode: f.endsWith(".sh") ? 0o755 : 0o644 });
        }
        git(seed, "add", "-A");
        git(seed, "commit", "-qm", "first");
        git(seed, "push", "-q", bare, "main");
    }
    git(bare, "update-server-info");
}
writeFileSync(globalConfig, "");
repository("plain");
repository("empty", {});
repository("many", Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`src/${i}.txt`, `${i}\n`])));
repository("configured", { ".mcp.json": JSON.stringify({ mcpServers: { x: { command: "true" } } }) });

// ---------------------------------------------------------------------------

const engines: InstanceType<typeof Engine>[] = [];
const logs: string[] = [];
let parent = "";
let home = "";

function start(more: Record<string, unknown> = {}) {
    const engine = new Engine({ listModels: async () => [], log: (m) => logs.push(m), clones: { home, temp: [], ...more } });
    engines.push(engine);
    const connect = () => {
        const events: (ServerEvent & { at: number })[] = [];
        const c = { subs: new Set<string>(), send: (ev: ServerEvent) => void events.push({ ...ev, at: performance.now() }) };
        engine.clients.add(c as never);
        const call = <T>(method: string, params: unknown = {}) => engine.handle(c as never, method as never, params as never) as Promise<T>;
        const clone = (url: string, o: Record<string, unknown> = {}) => call<ProjectInfo>("projects.clone", { id: `c${++n}`, url, parent, ...o });
        return { c, call, clone, events, cloning: () => events.filter((e) => e.type === "projects.cloning") as Extract<ServerEvent & { at: number }, { type: "projects.cloning" }>[] };
    };
    return { engine, connect, ...connect() };
}

/** How it was refused: what a window gets. */
const refused = (p: Promise<unknown>) => p.then((r) => { throw new Error(`not refused: ${JSON.stringify(r)}`); }, (e) => ({ code: e.code as string, message: e.message as string, folder: e.folder as string | undefined }));
async function until(fn: () => boolean, ms = 15_000) {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await Bun.sleep(10);
    expect(fn()).toBe(true);
}
/** Git processes of a clone in `parent` still running. */
const running = () => Bun.spawnSync(["ps", "-axo", "command"]).stdout.toString().split("\n").filter((l) => l.includes(parent));

beforeEach(() => {
    parent = join(base, `work-${n++}`);
    home = join(base, `home-${n++}`);
    mkdirSync(parent);
    mkdirSync(home);
    writeFileSync(globalConfig, "");
    asked = [];
    logs.length = 0;
    for (const f of ["gui.json", "trusted.json", "projects"]) rmSync(join(iso.home, f), { recursive: true, force: true });
});
const timing = { ...cloneTiming };
afterEach(async () => {
    process.env.PATH = realPath;
    Object.assign(cloneTiming, timing);
    for (const e of engines.splice(0)) await e.stop();
    // Whatever happened, no folder of a clone's own is left.
    expect(readdirSync(parent).filter((f) => f.startsWith(".cavvy"))).toEqual([]);
});
afterAll(async () => {
    await server.stop(true);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    iso.cleanup();
});

describe("what's a Git URL", () => {
    const TAKEN: [string, string, string][] = [
        ["https://github.com/octo/app", "https://github.com/octo/app", "app"],
        ["https://github.com/octo/app.git", "https://github.com/octo/app.git", "app"],
        ["  https://github.com/octo/app/ \n", "https://github.com/octo/app", "app"],
        ["http://git.example.com:8080/team/sub/app.git", "http://git.example.com:8080/team/sub/app.git", "app"],
        ["HTTPS://GitHub.com/Octo/App", "https://github.com/Octo/App", "App"],
        ["ssh://git@example.com:2222/team/app.git", "ssh://git@example.com:2222/team/app.git", "app"],
        ["git@github.com:octo/app.git", "git@github.com:octo/app.git", "app"],
        ["deploy@example.com:app.git", "deploy@example.com:app.git", "app"],
        ["github.com/octo/app", "https://github.com/octo/app.git", "app"],
        ["www.github.com/octo/app", "https://github.com/octo/app.git", "app"],
        ["gitlab.com/group/sub/app", "https://gitlab.com/group/sub/app.git", "app"],
        ["bitbucket.org/octo/app.git", "https://bitbucket.org/octo/app.git", "app"],
        ["octo/app", "https://github.com/octo/app.git", "app"],
        ["octo/app.js", "https://github.com/octo/app.js.git", "app.js"],
        ["octo/.github", "https://github.com/octo/.github.git", ".github"],
        ["https://github.com/octo/app/tree/main/src", "https://github.com/octo/app.git", "app"],
        ["https://www.github.com/octo/app/pull/12", "https://github.com/octo/app.git", "app"],
        ["github.com/octo/app/issues?q=is%3Aopen", "https://github.com/octo/app.git", "app"],
        ["https://github.com/octo/app?tab=readme-ov-file#usage", "https://github.com/octo/app", "app"],
        ["git clone https://github.com/octo/app.git", "https://github.com/octo/app.git", "app"],
        ["$ git clone 'git@github.com:octo/app.git'", "git@github.com:octo/app.git", "app"],
        ["https://me:tok@example.com/octo/app", "https://me:tok@example.com/octo/app", "app"],
        ["https://example.com/octo/my%20app.git", "https://example.com/octo/my%20app.git", "my app"],
    ];
    test.each(TAKEN)("%s", (text, url, name) => expect(cloneSource(text)).toEqual({ url, name }));

    const REFUSED = [
        "", "   ", "app", "/Users/me/app", "./app", "../app", "~/app", "C:\\app", "octo/app/src", "file:///etc", "FILE:///etc/x", "git://example.com/a/b",
        "ext::sh -c touch% /tmp/x", "ext::sh", "https::https://example.com/a", "git@example.com:a::b", "https://example.com/ext::x",
        "-u", "--upload-pack=x", "git clone --upload-pack=x https://example.com/a/b", "git clone https://example.com/a/b dir", "-oProxyCommand=x@example.com:a/b",
        "https://-example.com/a/b", "ssh://-oProxyCommand=x/a/b", "ssh://-oProxyCommand=x@example.com/a/b", "ssh://%2DoProxyCommand=x@example.com/a/b", "ssh://%2Dhost/a/b",
        "git@-example.com:a/b", "git@example.com:-a", "https://-u@example.com/a/b", "-octo/app", "octo/-app", "https://example.com/-app",
        "https://example.com/", "https://example.com/..", "https://example.com/a/%2e%2e%2fb", "git@example.com:..", "git@example.com:a/../b", "https://example.com/.git", "octo/..", "octo/.git",
        "https://example.com/a%2Fb/c%2Fd%00", "https://example.com/a\nb", "https://example.com/a%0Ab", "https://example.com/a\u202eb", "https://u:p%0a@example.com/a/b", "https://example.com/%zz",
        "https://github.com/octo", "github.com/octo", "github.com", "ssh://me:pw@example.com/a/b", "https://", "javascript:alert(1)", "x".repeat(5000),
    ];
    test.each(REFUSED)("not %j", (text) => expect(cloneSource(text)).toBeUndefined());

    test("two URLs of one repository", () => {
        const same = ["https://github.com/octo/app", "git@GitHub.com:octo/app.git", "ssh://git@github.com/octo/app", "https://me:tok@github.com/octo/app.git", "octo/app"];
        for (const a of same) for (const b of same) expect([a, b, sameRepositoryUrl(a, b)]).toEqual([a, b, true]);
        expect(sameRepositoryUrl("ssh://git@example.com:2222/a/b", "https://example.com/a/b")).toBe(true);
        for (const other of ["https://github.com/octo/app2", "https://gitlab.com/octo/app", "/Users/me/app", "git@github.com:other/app"]) expect(sameRepositoryUrl(same[0]!, other)).toBe(false);
        expect(sameRepositoryUrl("http://localhost:1/a/b", "http://localhost:2/a/b")).toBe(false);
        expect(sameRepositoryUrl("https://example.com/a/B", "https://example.com/a/b")).toBe(false);
    });

    test("git's progress in plain words", () => {
        expect(cloneStep("remote: Counting objects:  12% (3/25)")).toEqual({ step: "Preparing", percent: 12 });
        expect(cloneStep("Receiving objects:  45% (45/100), 1.20 MiB | 2.00 MiB/s")).toEqual({ step: "Receiving", percent: 45 });
        expect(cloneStep("Resolving deltas: 100% (3/3), done.")).toEqual({ step: "Unpacking", percent: 100 });
        expect(cloneStep("Updating files:   7% (21/300)")).toEqual({ step: "Checking out", percent: 7 });
        expect(cloneStep("remote: Receiving you loud and clear")).toBeUndefined();
        expect(cloneStep("fatal: early EOF")).toBeUndefined();
    });
});

describe("where it goes", () => {
    const folder = (...p: string[]) => {
        const d = join(base, `used-${n}`, ...p);
        mkdirSync(d, { recursive: true });
        return d;
    };
    const used = (...paths: string[]) => paths.map((path) => ({ path, seen: true }));

    test("beside the project used last that has a place beside it", () => {
        n++;
        const me = folder("Users", "me");
        const code = folder("Users", "me", "code");
        const app = folder("Users", "me", "code", "app");
        const o = { home: me, temp: [join(base, "no-temp")] };
        expect(besideLastUsed(used(app), o)).toBe(code);
        // The home folder, the disk, Cavvy's own, sessions without a project, temporary ones, and what's gone aren't.
        expect(besideLastUsed(used(me, "/", iso.home, join(iso.home, "x"), chatsRoot(), join(chatsRoot(), "x"), join(me, "gone", "x"), app), o)).toBe(code);
        expect(besideLastUsed(used(app), { home: me, temp: [folder("Users")] })).toBeUndefined();
        expect(besideLastUsed(used(join(tmpdir(), basename(base))))).toBeUndefined();
        expect(besideLastUsed(used(me), o)).toBeUndefined();
        expect(besideLastUsed([], o)).toBeUndefined();
    });

    test("a worktree counts as its main checkout", () => {
        n++;
        const main = folder("code", "app");
        git(main, "init", "-q", "-b", "main");
        git(main, "commit", "-q", "--allow-empty", "-m", "x");
        const beside = join(folder("elsewhere"), "wt");
        git(main, "worktree", "add", "-q", beside);
        const o = { home, temp: [] };
        expect(besideLastUsed(used(beside), o)).toBe(dirname(main));
        expect(besideLastUsed(used(join(main, ".claude", "worktrees", "gone")), o)).toBe(dirname(main));
    });

    test("projects.cloneTarget: the folder picked, else beside the last project, else ~/Projects; nothing is made", async () => {
        const { call, clone } = start();
        const url = at("plain.git");
        expect(await call<unknown>("projects.cloneTarget", { url })).toEqual({ name: "plain", parent: join(home, "Projects"), path: join(home, "Projects", "plain"), shown: tildePath(join(home, "Projects", "plain")) });
        expect(readdirSync(home)).toEqual([]);
        expect(await call<unknown>("projects.cloneTarget", { url, parent })).toEqual({ name: "plain", parent, path: join(parent, "plain"), shown: tildePath(join(parent, "plain")) });
        await clone(url);
        expect(await call<unknown>("projects.cloneTarget", { url: "octo/app" })).toEqual({ name: "app", parent, path: join(parent, "app"), shown: tildePath(join(parent, "app")) });
        // As the error about that same folder spells it.
        const there = await call<{ shown: string }>("projects.cloneTarget", { url, parent });
        expect((await refused(clone(url))).message).toBe(`Already cloned in ${there.shown}.`);
        expect(await refused(call("projects.cloneTarget", { url: "nope" }))).toEqual({ code: "bad_url", message: "That isn't a Git URL.", folder: undefined });
    });

    test("projects.cloneTarget: that repository there already, and a free name for another, which projects.clone takes", async () => {
        const { call, clone } = start();
        const url = at("plain.git");
        await clone(url);
        mkdirSync(join(parent, "plain-2"));
        for (const u of [url, at("plain"), url.replace("://", "://me:pw@")]) expect(await call<unknown>("projects.cloneTarget", { url: u, parent })).toMatchObject({ path: join(parent, "plain"), copy: "plain-3" });
        // Beside the project used last, which has been looked at, without the folder being picked.
        expect(await call<unknown>("projects.cloneTarget", { url })).toMatchObject({ parent, copy: "plain-3" });
        // Something else by that name isn't it.
        mkdirSync(join(parent, "other"));
        expect(await call<object>("projects.cloneTarget", { url: at("other.git"), parent })).not.toHaveProperty("copy");

        const made = await call<ProjectInfo>("projects.clone", { id: "copy", url, parent, name: "plain-3" });
        expect(made).toMatchObject({ path: join(parent, "plain-3"), name: "plain-3", exists: true });
        expect([trustedByUser(made.path), readdirSync(join(parent, "plain-2")), readdirSync(parent).sort()]).toEqual([false, [], ["other", "plain", "plain-2", "plain-3"]]);
        // Taken by then: nothing is replaced.
        expect(await refused(call("projects.clone", { id: "again", url, parent, name: "plain-2" }))).toMatchObject({ code: "exists", folder: join(parent, "plain-2") });
        for (const name of ["../plain-4", "plain", "plain-", "plain-0", "plain-4/x", "elsewhere", "-4", ".."]) expect(await refused(call("projects.clone", { id: name, url, parent, name }))).toMatchObject({ code: "invalid" });
        expect(readdirSync(parent)).toHaveLength(4);
    });

    test("a folder macOS guards isn't looked in for a URL just typed, until the user has been there or picks it", async () => {
        const desktop = join(home, "Desktop"), url = at("plain.git"), there = join(desktop, "plain");
        mkdirSync(desktop);
        git(base, "clone", "-q", join(served, "plain.git"), there);
        git(there, "remote", "set-url", "origin", url);
        const used = (seen: boolean) => () => [{ path: join(desktop, "app"), seen }];
        mkdirSync(join(desktop, "app"));
        const clones = () => new GitClones({ home, temp: [], guarded: (p) => (p.startsWith(desktop) ? desktop : undefined) });
        expect(await clones().look(url, undefined, used(false))).toEqual({ name: "plain", parent: desktop, path: there });
        expect(await clones().look(url, undefined, used(true))).toMatchObject({ path: there, copy: "plain-2" });
        expect(await clones().look(url, desktop, used(false))).toMatchObject({ path: there, copy: "plain-2" });
        // Clone looks, so what it found is said from then on.
        const pressed = clones();
        expect(await refused(pressed.clone({ id: "a", url, used: used(false), onStep() {} }))).toMatchObject({ code: "cloned", folder: there });
        expect(await pressed.look(url, undefined, used(false))).toMatchObject({ copy: "plain-2" });
    });

    test("~/Projects is made when it isn't there, and goes again when the clone fails; another folder isn't made", async () => {
        const { call } = start();
        const projects = join(home, "Projects");
        expect(await refused(call("projects.clone", { id: "a", url: at("none.git") }))).toMatchObject({ code: "no_access" });
        expect(existsSync(projects)).toBe(false);
        expect(await call<ProjectInfo>("projects.clone", { id: "b", url: at("plain.git") })).toMatchObject({ path: join(projects, "plain"), exists: true });
        expect(readdirSync(projects)).toEqual(["plain"]);
        const gone = join(parent, "gone");
        expect(await refused(call("projects.clone", { id: "c", url: at("plain.git"), parent: gone }))).toMatchObject({ code: "clone_failed", message: expect.stringContaining("isn't there") });
        expect(existsSync(gone)).toBe(false);
        for (const own of [iso.home, chatsRoot()]) expect(await refused(call("projects.clone", { id: "d", url: at("plain.git"), parent: own }))).toMatchObject({ code: "clone_failed" });
        expect(await refused(call("projects.clone", { id: "d", url: at("plain.git"), parent: "relative" }))).toMatchObject({ code: "invalid" });
    });
});

describe("cloning", () => {
    test("the repository, whole and under its name, first among the recent projects", async () => {
        const { call, clone } = start();
        const info = await clone(at("plain.git"));
        const path = join(parent, "plain");
        expect(info).toMatchObject({ path, name: "plain", exists: true, git: true, branch: "main", needsTrust: [], askTrust: true });
        expect(info.startMode).toBeTruthy();
        expect(readdirSync(parent)).toEqual(["plain"]);
        expect(readFileSync(join(path, "README.md"), "utf8")).toBe("hello\n");
        expect(git(path, "status", "--porcelain")).toBe("");
        expect((await call<ProjectInfo[]>("projects.recent"))[0]!.path).toBe(path);
        // Only what Git writes for any clone: none of the settings this one ran with.
        const config = git(path, "config", "--local", "--list", "--name-only").split("\n").filter((k) => !k.startsWith("core."));
        expect(config.sort()).toEqual(["branch.main.merge", "branch.main.remote", "remote.origin.fetch", "remote.origin.url"]);
        expect(readFileSync(join(path, ".git", "config"), "utf8")).not.toMatch(/hookspath|fsmonitor|protocol|lowspeed/i);
        // As open to others as any folder made here, though it was cloned in a private one.
        const plain = join(parent, "other");
        mkdirSync(plain);
        expect(statSync(path).mode).toBe(statSync(plain).mode);
    });

    test("says how far it is, only to the window that asked, at most about five times a second", async () => {
        process.env.GIT_PROGRESS_DELAY = "0";
        try {
            const { clone, cloning, connect } = start();
            const other = connect();
            const shim = join(base, `slow-${n++}`);
            mkdirSync(shim);
            // Git's own lines, many at once, before the real clone.
            writeFileSync(join(shim, "git"), `#!/bin/sh\ncase "$*" in *" clone "*) i=0; while [ $i -lt 100 ]; do printf 'Receiving objects: %3d%% (1/2)\\r' $i >&2; i=$((i+1)); sleep 0.01; done;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
            process.env.PATH = `${shim}:${realPath}`;
            await clone(at("smart/many.git"), { id: "mine" });
            const said = cloning();
            expect(said[0]).toMatchObject({ id: "mine", step: "Connecting" });
            expect(said.length).toBeGreaterThan(3);
            expect(said.some((e) => e.step === "Receiving" && e.percent! > 0 && e.percent! <= 100)).toBe(true);
            for (const e of said) expect(Object.keys(e).filter((k) => !["type", "id", "step", "percent", "at"].includes(k))).toEqual([]);
            for (let i = 1; i < said.length; i++) expect(said[i]!.at - said[i - 1]!.at).toBeGreaterThan(150);
            expect(other.cloning()).toEqual([]);
        } finally {
            delete process.env.GIT_PROGRESS_DELAY;
        }
    });

    test("an empty repository opens", async () => {
        const { clone } = start();
        expect(await clone(at("empty.git"))).toMatchObject({ path: join(parent, "empty"), exists: true, git: true, needsTrust: [] });
    });

    test("cancelled in the middle: git is gone, and so is everything of it", async () => {
        const { call, clone, cloning } = start();
        const asking = refused(clone(at("stall/many.git"), { id: "x" }));
        await until(() => asked.some((p) => p.endsWith("/git-upload-pack")) && cloning().length > 0);
        expect(running().length).toBeGreaterThan(0);
        expect(readdirSync(parent)).toEqual([expect.stringMatching(/^\.cavvy-clone-[0-9a-f]{16}$/)]);
        // A second one into the same place, or by the same id, isn't started.
        expect(await refused(clone(at("stall/many.git")))).toMatchObject({ code: "clone_failed", message: expect.stringContaining("being cloned already") });
        expect(await refused(clone(at("plain.git"), { id: "x" }))).toMatchObject({ code: "invalid" });
        expect(await call<unknown>("projects.cloneCancel", { id: "x" })).toBeNull();
        expect(readdirSync(parent)).toEqual([]);
        expect(await asking).toEqual({ code: "cancelled", message: "Cancelled.", folder: undefined });
        expect(running()).toEqual([]);
        // Nothing to cancel is no error, and the same one can be cloned again.
        await call("projects.cloneCancel", { id: "x" });
        await clone(at("smart/many.git"), { id: "x" });
    });

    test("cancelled as it's asked for, before git runs", async () => {
        const { call, clone } = start();
        const asking = refused(clone(at("plain.git"), { id: "x" }));
        await call("projects.cloneCancel", { id: "x" });
        expect(await asking).toMatchObject({ code: "cancelled" });
        expect(readdirSync(parent)).toEqual([]);
    });

    test("stops with the server, and goes on without the window", async () => {
        const one = start();
        const asking = refused(one.clone(at("stall/many.git")));
        await until(() => asked.some((p) => p.endsWith("/git-upload-pack")));
        await one.engine.stop();
        expect(await asking).toMatchObject({ code: "cancelled" });
        expect(readdirSync(parent)).toEqual([]);
        expect(running()).toEqual([]);

        const two = start();
        const cloning = two.clone(at("smart/many.git"));
        two.engine.clients.delete(two.c as never);
        await cloning;
        expect(two.cloning()).toEqual([]);
        expect((await two.connect().call<ProjectInfo[]>("projects.recent"))[0]!.path).toBe(join(parent, "many"));
    });

    test("no more than four at once", async () => {
        const { call, clone } = start();
        const four = Array.from({ length: 4 }, (_, i) => {
            cpSync(join(served, "plain.git"), join(served, `s${i}.git`), { recursive: true });
            return refused(clone(at(`stall/s${i}.git`), { id: `s${i}` }));
        });
        expect(await refused(clone(at("plain.git")))).toMatchObject({ code: "clone_failed", message: expect.stringContaining("Too many") });
        await Promise.all(four.map((_, i) => call("projects.cloneCancel", { id: `s${i}` })));
        await Promise.all(four);
    });

    test("gives up on a server that stops sending", async () => {
        cloneTiming.stalledSeconds = 1;
        const { clone } = start();
        expect(await refused(clone(at("stall/many.git")))).toEqual({ code: "clone_failed", message: "127.0.0.1 stopped sending. Try again.", folder: undefined });
        expect(readdirSync(parent)).toEqual([]);
    });
});

describe("what's there stays", () => {
    test("the same repository: already cloned, whatever URL it came from", async () => {
        const { clone } = start();
        await clone(at("plain.git"));
        const path = join(parent, "plain");
        asked = [];
        const there = { code: "cloned", message: expect.stringMatching(/^Already cloned in .*plain\.$/), folder: path };
        for (const url of [at("plain.git"), at("plain"), at("plain.git").replace("://", "://me:pw@")]) expect(await refused(clone(url))).toEqual(there);
        git(path, "remote", "rename", "origin", "upstream");
        expect(await refused(clone(at("plain.git")))).toEqual(there);
        git(path, "remote", "add", "origin", at("other/plain.git"));
        expect(await refused(clone(at("plain.git")))).toMatchObject({ code: "exists", folder: path });
        expect(asked).toEqual([]);
    });

    test("anything else by that name is left as it is", async () => {
        const { clone } = start();
        const path = join(parent, "plain");
        const make: Record<string, () => void> = {
            file: () => writeFileSync(path, "mine"),
            "empty folder": () => mkdirSync(path),
            "full folder": () => { mkdirSync(path); writeFileSync(join(path, "a"), "mine"); },
            "link to nothing": () => symlinkSync(join(parent, "nowhere"), path),
            "repository without a remote": () => git(parent, "init", "-q", path),
        };
        for (const [what, fn] of Object.entries(make)) {
            fn();
            const before = Bun.spawnSync(["ls", "-laiR", parent]).stdout.toString();
            expect([what, await refused(clone(at("plain.git")))]).toEqual([what, { code: "exists", message: expect.stringMatching(/plain already exists\. Choose another place\.$/), folder: path }]);
            expect(Bun.spawnSync(["ls", "-laiR", parent]).stdout.toString()).toBe(before);
            rmSync(path, { recursive: true });
        }
        expect(asked).toEqual([]);
        // A repository around the folder isn't taken for the one in it.
        git(parent, "init", "-q");
        git(parent, "remote", "add", "origin", at("plain.git"));
        mkdirSync(path);
        expect(await refused(clone(at("plain.git")))).toMatchObject({ code: "exists" });
    });

    test("nor is what turns up there while it clones, an empty folder included", async () => {
        const { clone } = start();
        const path = join(parent, "plain");
        const shim = join(base, `late-${n++}`);
        mkdirSync(shim);
        writeFileSync(join(shim, "git"), `#!/bin/sh\n"${realGit}" "$@"; code=$?\ncase "$*" in *" clone "*) mkdir "${path}";; esac\nexit $code\n`, { mode: 0o755 });
        process.env.PATH = `${shim}:${realPath}`;
        expect(await refused(clone(at("plain.git")))).toMatchObject({ code: "exists", folder: path });
        expect([readdirSync(parent), readdirSync(path)]).toEqual([["plain"], []]);
    });

    test("leftovers of a crash go with the next clone there, and nothing that only looks like them", async () => {
        const { clone } = start();
        const gone = Bun.spawnSync(["true"]).pid;
        const leave = (name: string, owner?: unknown) => {
            mkdirSync(join(parent, name, "repo"), { recursive: true });
            if (owner !== undefined) writeFileSync(join(parent, name, "cavvy-clone.json"), JSON.stringify(owner));
            return name;
        };
        const mine = leave(".cavvy-clone-0000000000000001", { pid: gone, host: hostname() });
        const kept = [
            leave(".cavvy-clone-0000000000000002"),
            leave(".cavvy-clone-0000000000000003", { pid: process.ppid, host: hostname() }),
            leave(".cavvy-clone-0000000000000004", { pid: gone, host: "another-machine" }),
            leave(".cavvy-clone-notes", { pid: gone, host: hostname() }),
            leave("cavvy-clone-0000000000000005", { pid: gone, host: hostname() }),
        ];
        await clone(at("plain.git"));
        await until(() => !existsSync(join(parent, mine)));
        expect(readdirSync(parent).sort()).toEqual([...kept, "plain"].sort());
        for (const k of kept) rmSync(join(parent, k), { recursive: true });
    });
});

describe("refused", () => {
    test("not a Git URL: nothing is run", async () => {
        const shim = join(base, `never-${n++}`);
        mkdirSync(shim);
        writeFileSync(join(shim, "git"), `#!/bin/sh\ntouch "${join(shim, "ran")}"\n`, { mode: 0o755 });
        process.env.PATH = `${shim}:${realPath}`;
        const { clone } = start();
        for (const url of [`ext::sh -c "touch ${parent}/x"`, `file://${served}/plain.git`, join(served, "plain.git"), "--upload-pack=touch x", "ssh://-oProxyCommand=x/a/b"]) {
            expect(await refused(clone(url))).toEqual({ code: "bad_url", message: "That isn't a Git URL.", folder: undefined });
        }
        expect([existsSync(join(shim, "ran")), readdirSync(parent)]).toEqual([false, []]);
    });

    test("a URL the user's Git rewrites to a file or a command isn't followed", async () => {
        const { clone } = start();
        for (const to of [`file://${served}/`, `ext::sh -c "touch ${parent}/x" `]) {
            writeFileSync(globalConfig, "");
            git(base, "config", "--global", `url.${to}.insteadOf`, "https://rewritten.invalid/");
            git(base, "config", "--global", "protocol.ext.allow", "always");
            expect(await refused(clone("https://rewritten.invalid/plain.git"))).toMatchObject({ code: "clone_failed" });
            expect(readdirSync(parent)).toEqual([]);
        }
        // To another server it is, as in a terminal.
        writeFileSync(globalConfig, "");
        git(base, "config", "--global", `url.${at("")}.insteadOf`, "https://rewritten.invalid/");
        expect(await clone("https://rewritten.invalid/plain.git")).toMatchObject({ path: join(parent, "plain") });
    });

    test("not there, private, a failing server, no server, no Git", async () => {
        const { clone } = start();
        const noAccess = { code: "no_access", message: "Couldn't get that repository. Check the URL, and that you have access.", folder: undefined };
        expect(await refused(clone(at("none.git")))).toEqual(noAccess);
        expect(await refused(clone(at("denied/plain.git")))).toEqual(noAccess);
        expect(await refused(clone(at("broken/plain.git")))).toMatchObject({ code: "clone_failed", message: expect.stringContaining("500") });
        expect(await refused(clone("http://127.0.0.1:1/plain.git"))).toEqual({ code: "clone_failed", message: "Couldn't reach 127.0.0.1.", folder: undefined });
        expect(readdirSync(parent)).toEqual([]);
        const empty = join(base, `no-git-${n++}`);
        mkdirSync(empty);
        // A relative entry on PATH isn't looked in.
        process.env.PATH = `${empty}:.:relative`;
        expect(await refused(clone(at("plain.git")))).toEqual({ code: "clone_failed", message: "Git isn't installed.", folder: undefined });
        process.env.PATH = realPath;
        chmodSync(parent, 0o555);
        expect(await refused(clone(at("plain.git")))).toMatchObject({ code: "clone_failed", message: expect.stringContaining("can't write there") });
        chmodSync(parent, 0o755);
    });

    test.skipIf(process.platform !== "darwin")("Apple's stand-in for git isn't run without the developer tools", async () => {
        process.env.PATH = "/usr/bin:/bin";
        const { clone } = start({ developerTools: async () => false });
        expect(await refused(clone(at("plain.git")))).toMatchObject({ code: "clone_failed", message: "Git isn't installed." });
    });

    test("what ssh says: no key, an unknown host, no repository", async () => {
        const { clone } = start();
        const ssh = join(base, `ssh-${n++}`);
        const says = async (text: string) => {
            writeFileSync(ssh, `#!/bin/sh\necho "$*" >> "${ssh}.args"\ncat >&2 <<'X'\n${text}\nX\nexit 255\n`, { mode: 0o755 });
            // The user's own ssh command, set for the folder it's cloned in.
            writeFileSync(`${ssh}.inc`, `[core]\n\tsshCommand = ${ssh} -i own-key\n`);
            writeFileSync(globalConfig, `[includeIf "gitdir:${parent}/"]\n\tpath = ${ssh}.inc\n`);
            return await refused(clone("git@example.com:octo/app.git"));
        };
        expect(await says("git@example.com: Permission denied (publickey).")).toEqual({ code: "ssh", message: "example.com didn't accept an SSH key from here. The https URL may work.", folder: undefined });
        expect(await says("Host key verification failed.")).toMatchObject({ code: "ssh", message: expect.stringContaining("The https URL may work.") });
        expect(await says("ERROR: Repository not found.")).toMatchObject({ code: "no_access" });
        expect(await says("ssh: Could not resolve hostname example.com: nodename nor servname provided")).toMatchObject({ code: "clone_failed", message: "Couldn't reach example.com." });
        expect(readFileSync(`${ssh}.args`, "utf8").split("\n")[0]).toStartWith("-i own-key ");
    });

    test("on GitHub, gh's sign-in is used once the user's own has no way in, and only for that run", async () => {
        const bin = join(base, `gh-${n++}`);
        mkdirSync(bin);
        const log = join(bin, "log");
        // Git refuses until it's given gh's helper; then it clones from here in place of GitHub.
        writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in\n*" clone "*) echo "$*" >> "${log}"\n  case "$*" in *"auth git-credential"*) ;; *) echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2; exit 128;; esac;;\nesac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
        writeFileSync(globalConfig, `[url "${at("")}"]\n\tinsteadOf = https://github.com/octo/\n`);
        process.env.PATH = `${bin}:/usr/bin:/bin`;
        const gh = (code: number) => writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "gh $*" >> "${log}"\nexit ${code}\n`, { mode: 0o755 });
        const { clone } = start({ developerTools: async () => true });
        if (!Bun.which("gh", { PATH: process.env.PATH })) expect(await refused(clone("octo/plain"))).toMatchObject({ code: "no_access" });
        gh(1);
        expect(await refused(clone("octo/plain"))).toEqual({ code: "sign_in", message: "Couldn't get that repository. If it's private, run `gh auth login` in a terminal.", folder: undefined });
        gh(0);
        rmSync(log);
        await clone("octo/plain");
        const ran = readFileSync(log, "utf8").trim().split("\n");
        expect(ran).toHaveLength(3);
        expect(ran[0]).not.toContain("credential");
        expect(ran[1]).toBe("gh auth status --hostname github.com");
        expect(ran[2]).toContain(`credential.https://github.com.helper= -c credential.https://github.com.helper=!'${join(bin, "gh")}' auth git-credential`);
        expect(readFileSync(join(parent, "plain", ".git", "config"), "utf8")).not.toContain("credential");
    });
});

describe("nothing of it runs or is trusted", () => {
    test("trust in the folder around it doesn't reach it, nor does what the user said of one there before", async () => {
        const { engine, call, clone } = start();
        trustFolder(parent);
        const path = join(parent, "configured");
        mkdirSync(path);
        trustFolder(path);
        rmSync(path, { recursive: true });
        const info = await clone(at("configured.git"));
        expect(info).toMatchObject({ path, trusted: false, needsTrust: [".mcp.json"] });
        expect([isTrusted(path), trustedByUser(path), trustedByUser(join(path, "src")), trustIsOwn(path), trustedByUser(parent)]).toEqual([false, false, false, true, true]);
        await expect(call("session.create", { cwd: path })).rejects.toMatchObject({ code: "needs_trust" });
        // The user's own yes does.
        expect(await call<ProjectInfo>("projects.trust", { path, trust: true })).toMatchObject({ trusted: true, needsTrust: [] });
        expect(engine.inspectProject(path).trusted).toBe(true);
    });

    test("one with nothing to run asks nothing, in a worktree of its own too, and still isn't trusted", async () => {
        const { call, clone } = start();
        trustFolder(parent);
        const { path, needsTrust } = await clone(at("plain.git"));
        expect([needsTrust, trustedByUser(path)]).toEqual([[], false]);
        const inside = (await call<SessionSnapshot>("session.create", { cwd: path, worktree: { about: "add a page" } })).state;
        expect(inside.cwd).toStartWith(join(path, ".claude", "worktrees"));
        expect(trustedByUser(inside.cwd)).toBe(false);
        // A worktree put in the trusted folder beside it has the same files: no more trusted for that.
        const out = join(parent, "beside");
        await call("projects.createWorktree", { path, branch: "beside", location: out });
        expect([existsSync(join(out, "README.md")), trustedByUser(out)]).toEqual([true, false]);
    });

    test("no hook or filter of the repository's runs", async () => {
        const template = join(base, `template-${n++}`);
        const ran = join(template, "ran");
        mkdirSync(join(template, "hooks"), { recursive: true });
        writeFileSync(join(template, "hooks", "post-checkout"), `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
        const name = `filtered-${n++}`;
        repository(name, { ".gitattributes": "z.txt filter=local\n", "a.sh": `#!/bin/sh\ntouch "${ran}"\ncat\n`, "z.txt": "text\n" });
        writeFileSync(globalConfig, `[init]\n\ttemplateDir = ${template}\n[filter "local"]\n\tsmudge = ./a.sh\n\trequired = true\n`);
        // Both would have, in a terminal.
        git(base, "clone", "-q", join(served, `${name}.git`), join(parent, "terminal"));
        expect(existsSync(ran)).toBe(true);
        rmSync(ran);
        const { clone } = start();
        const { path } = await clone(at(`${name}.git`));
        expect([existsSync(ran), readFileSync(join(path, "z.txt"), "utf8"), existsSync(join(path, ".git", "hooks", "post-checkout"))]).toEqual([false, "text\n", true]);
    });
});

test("a password in the URL is in no message, event, log or file of Cavvy's", async () => {
    const { clone, events, call } = start();
    const secret = "secret-token-1234";
    const url = (path: string) => at(path).replace("://", `://me:${secret}@`);
    const said: unknown[] = [];
    for (const path of ["denied/plain.git", "none.git", "broken/plain.git"]) said.push(await refused(clone(url(path))));
    said.push(await refused(clone(`https://me:${secret}@127.0.0.1:1/plain.git`)), await refused(clone(`https://me:${secret}@github.com/`)));
    said.push(await call("projects.cloneTarget", { url: url("locked/plain.git"), parent }));
    said.push(await clone(url("locked/plain.git")), await refused(clone(url("locked/plain.git"))));
    writeFileSync(join(parent, "many"), "");
    said.push(await refused(clone(url("many.git"))), await call("projects.recent"));
    expect(JSON.stringify([said, events, logs])).not.toContain(secret);
    const files = readdirSync(iso.home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    expect(files.map((f) => f.name)).toContain("gui.json");
    for (const f of files) expect([f.name, readFileSync(join(f.parentPath, f.name)).includes(secret)]).toEqual([f.name, false]);
});
