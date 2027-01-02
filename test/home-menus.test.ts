// Home's Project and Branch menus (gui/src/components/HomeMenus.tsx): a line for each project, its worktrees not
// projects of their own, and a line for each worktree, by what tells them apart. And what the server says for them
// (projects.recent, projects.inspect).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { componentCode, elements } from "./gui-component-harness";
import type { GitBranchList, ProjectInfo, WorktreeInfo } from "../src/server/protocol";
import { newSessionIn, NO_PROJECT, projectFolder, recentProjects } from "../gui/src/lib/home-project";
import { findStart, startRows, type UsualStart } from "../gui/src/lib/start-rows";
import { findWorktrees, worktreeRow, worktreeRows } from "../gui/src/lib/worktree-rows";

const project = (path: string, of?: string) => ({ path, name: path.split("/").at(-1)!, exists: true, trusted: true, needsTrust: [], ...(of ? { project: of } : {}) }) as unknown as ProjectInfo;
const wt = (path: string, o: Partial<WorktreeInfo> = {}): WorktreeInfo => ({ path, detached: !o.branch, current: false, exists: true, main: false, managed: path.includes("/.claude/worktrees/"), head: "2d73c1abb", ...o });
const OWN = "/home/me/app/.claude/worktrees";

test("a worktree belongs to its project: by its server's word, or by where Cavvy keeps them", () => {
    expect(projectFolder("/home/me/scratch/try", "/home/me/app")).toBe("/home/me/app");
    // An older server, or not heard yet.
    expect(projectFolder(`${OWN}/fix-login`)).toBe("/home/me/app");
    expect(projectFolder("C:\\code\\app\\.claude\\worktrees\\fix-login")).toBe("C:\\code\\app");
    expect(projectFolder(`${OWN}/fix-login/packages/web`)).toBe(`${OWN}/fix-login/packages/web`);
    expect(projectFolder("/home/me/app")).toBe("/home/me/app");
    // A repository of its own that happens to be there.
    expect(projectFolder(`${OWN}/demo`, `${OWN}/demo`)).toBe(`${OWN}/demo`);
    // Each project once, where its last used folder was.
    expect(recentProjects([project(`${OWN}/fix-login`), project("/home/me/web"), project("/home/me/app"), project("/home/me/scratch/try", "/home/me/app"), project("/home/me/Desktop")])).toEqual([
        { path: "/home/me/app", name: "app" }, { path: "/home/me/web", name: "web" }, { path: "/home/me/Desktop", name: "Desktop" },
    ]);
    // Two of one name: where each is.
    expect(recentProjects([project("/home/me/code/app"), project("/home/me/app"), project("/app"), project("/home/me/web")], "/home/me")).toEqual([
        { path: "/home/me/code/app", name: "app", where: "~/code" }, { path: "/home/me/app", name: "app", where: "~" }, { path: "/app", name: "app", where: "/" }, { path: "/home/me/web", name: "web" },
    ]);
});

test("No project isn't one of the projects, and a session there is started without one", () => {
    const none = { ...project("/home/me/cavvy-chats"), name: NO_PROJECT, none: true } as ProjectInfo;
    expect(recentProjects([none, project("/home/me/web")])).toEqual([{ path: "/home/me/web", name: "web" }]);
    expect([newSessionIn("web"), newSessionIn(NO_PROJECT)]).toEqual(["New session in web", "New session without a project"]);
});

test("a worktree's line says its branch, or its folder; where it is only when that says something, and what's wrong with it", () => {
    const line = (w: WorktreeInfo) => { const { name, where, note, problem, gone } = worktreeRow(w, "/home/me"); return { name, ...(where && { where }), ...(note && { note }), ...(problem && { problem }), ...(gone && { gone }) }; };
    expect(line(wt("/home/me/app", { branch: "main", main: true }))).toEqual({ name: "main", note: "Main checkout" });
    expect(line(wt(`${OWN}/fix-login`, { branch: "fix/login" }))).toEqual({ name: "fix/login" });
    expect(line(wt(`${OWN}/quiet-harbor`))).toEqual({ name: "quiet-harbor" });
    // Elsewhere: its folder, unless the branch already names it; on no branch, the folder it's in.
    expect(line(wt("/home/me/review", { branch: "fix/login" }))).toEqual({ name: "fix/login", where: "~/review" });
    expect(line(wt("/home/me/login", { branch: "fix/login" }))).toEqual({ name: "fix/login" });
    expect(line(wt("/tmp/try/base"))).toEqual({ name: "base", where: "/tmp/try" });
    expect(line(wt("/mnt/usb/app", { branch: "old", locked: "on a disk" }))).toEqual({ name: "old", note: "Locked", problem: true });
    expect(line(wt(`${OWN}/gone`, { branch: "gone", exists: false, prunable: "gitdir points nowhere" }))).toEqual({ name: "gone", note: "Folder missing", problem: true, gone: true });
    // The whole of it is in the tooltip.
    expect(worktreeRow(wt("/home/me/review"), "/home/me").title).toBe("~/review\nNo branch · 2d73c1a");
    expect(worktreeRow(wt("/mnt/usb/app", { branch: "old", locked: "on a disk" })).title).toBe("/mnt/usb/app\nLocked: on a disk");
});

test("the main checkout, this folder, then what a session worked in last; branches before the rest, what's gone last", () => {
    const list = [
        wt(`${OWN}/gone`, { branch: "gone", exists: false }), wt(`${OWN}/loose`), wt(`${OWN}/b`, { branch: "b" }), wt(`${OWN}/older`, { branch: "older" }),
        wt(`${OWN}/newer`), wt(`${OWN}/here`, { branch: "here", current: true }), wt("/home/me/app", { branch: "main", main: true }),
    ];
    const rows = worktreeRows(list, [{ cwd: `${OWN}/older`, updatedAt: 10 }, { cwd: `${OWN}/newer/packages/web`, updatedAt: 20 }, { cwd: `${OWN}/older`, updatedAt: 5 }]);
    expect(rows.map((r) => r.name)).toEqual(["main", "here", "newer", "older", "b", "loose", "gone"]);
    // Git says /private/tmp where a session's folder may say /tmp, and either way round.
    const tmp = worktreeRows([wt("/private/tmp/a", { branch: "a" }), wt("/private/tmp/b", { branch: "b" }), wt("/private/tmp/c", { branch: "c" })], [{ cwd: "/tmp/b", updatedAt: 1 }, { cwd: "/private/tmp/c/src", updatedAt: 2 }]);
    expect(tmp.map((r) => r.name)).toEqual(["c", "b", "a"]);
    // Where one is, only when another has its name.
    expect(worktreeRows([wt(`${OWN}/base`), wt("/tmp/a/base"), wt("/tmp/a/try"), wt("/home/me/review", { branch: "fix/login" })], [], "/home/me").map((r) => [r.name, r.where])).toEqual([["fix/login", undefined], ["base", undefined], ["base", "/tmp/a"], ["try", undefined]]);
    // Every word, in the branch or the path.
    expect(findWorktrees(rows, " OLD ").map((r) => r.name)).toEqual(["older"]);
    expect(findWorktrees(rows, "worktrees new").map((r) => r.name)).toEqual(["newer"]);
    expect(findWorktrees(rows, "  ")).toHaveLength(7);
    expect(findWorktrees(rows, "nope")).toEqual([]);
});

// ---- The Branch menu, drawn -------------------------------------------------------------------------

const node = (tag: any, props: Record<string, any> | null, ...children: any[]): any => (typeof tag === "function" ? tag({ ...(props ?? {}), children: children.length === 1 ? children[0] : children }) : { tag, props: props ?? {}, children });
const text = (t: any): string => (Array.isArray(t) ? t.map(text).join(" ").replace(/ +/g, " ").trim() : t && typeof t === "object" ? text(t.children) : t == null || typeof t === "boolean" ? "" : String(t));

function menu(o: { worktrees?: WorktreeInfo[]; error?: string; offered?: boolean; own?: boolean }) {
    const did: string[] = [];
    const WorktreeMenu = componentCode("WorktreeMenu", {
        node, React: { Fragment: "Fragment" },
        Show: (p: any) => (p.when ? p.children : p.fallback),
        For: (p: any) => (p.each?.length ? p.each.map((x: unknown, i: number) => p.children(x, () => i)) : p.fallback),
        createSignal: (v: unknown) => [() => v, () => undefined], createMemo: (f: () => unknown) => f, createEffect: () => undefined,
        on: (deps: () => unknown, f: (v: unknown) => unknown) => () => f(deps()),
        Menu: (p: any) => ({ tag: "Menu", props: p, children: [p.children] }),
        Check: "Check", FolderDown: "FolderDown", FolderOpen: "FolderOpen", GitPullRequest: "GitPullRequest", Plus: "Plus", Search: "Search", Trash2: "Trash2",
        worktreeRows, findWorktrees, recentProjects, startRows, findStart, openNoProject: () => undefined,
    }, undefined, "HomeMenus");
    const tree = WorktreeMenu({
        open: true, anchor: () => undefined, onClose: () => undefined, sessions: [], home: "/home/me", offered: false, own: false, ...o,
        onOwn: () => did.push("own"), onPick: (p: string) => did.push(p), onRemove: (w: WorktreeInfo) => did.push(`remove ${w.path}`), onCreate: () => did.push("create"), onPullRequest: () => did.push("pr"),
    });
    const buttons = elements(tree, "button");
    const items = buttons.filter((b) => b.props.class === "menu-item");
    return { tree, did, buttons, items, lines: items.map((b) => `${b.props["aria-checked"] || b.props["aria-selected"] ? "✓ " : ""}${text(b)}`), search: elements(tree, "input").length };
}

test("the project menu: the recent projects, then No project, ticked when it's the choice, Open folder and Clone from a Git URL", () => {
    const did: string[] = [];
    const chats = "/home/me/cavvy-chats";
    const ProjectMenu = componentCode("ProjectMenu", {
        node, React: { Fragment: "Fragment" }, Show: (p: any) => (p.when ? p.children : p.fallback), For: (p: any) => (p.each?.length ? p.each.map((x: unknown) => p.children(x)) : p.fallback),
        Menu: (p: any) => ({ tag: "Menu", props: p, children: [p.children] }), Check: "Check", FolderDown: "FolderDown", FolderOpen: "FolderOpen",
        recentProjects, NO_PROJECT, isNoProject: (p?: string) => p === chats, openNoProject: async () => void did.push("none"),
    }, undefined, "HomeMenus");
    const open = (value: string | undefined, projects: ProjectInfo[]) => {
        const tree = ProjectMenu({ open: true, anchor: () => undefined, onClose: () => did.push("closed"), projects, value, home: "/home/me", onPick: (p: string) => did.push(p), onBrowse: () => did.push("browse") });
        const items = elements(tree, "button");
        return { tree, items, lines: items.map((b) => `${b.props["aria-checked"] ? "✓ " : ""}${text(b)}`) };
    };
    const projects = [{ ...project(chats), none: true } as ProjectInfo, project("/home/me/web")];
    const m = open(chats, projects);
    expect(m.lines).toEqual(["web", "✓ No project", "Open folder…", "Clone from a Git URL…"]);
    expect(m.items.map((b) => b.props.role)).toEqual(["menuitemradio", "menuitemradio", "menuitem", "menuitem"]);
    // Its folder is nobody's business here.
    expect(JSON.stringify(m.items.map((b) => b.props))).not.toContain("cavvy-chats");
    m.items[1]!.props.onClick();
    expect(did).toEqual(["closed", "none"]);
    expect(open("/home/me/web", projects).lines).toEqual(["✓ web", "No project", "Open folder…", "Clone from a Git URL…"]);
    // Nothing but No project so far.
    const bare = open(chats, projects.slice(0, 1));
    expect(bare.lines).toEqual(["✓ No project", "Open folder…", "Clone from a Git URL…"]);
    expect(text(bare.tree)).toContain("No projects yet.");
});

test("the Branch menu: a worktree of its own, the worktrees, then making one", () => {
    const list = [wt("/home/me/app", { branch: "main", main: true, current: true }), wt(`${OWN}/fix-login`, { branch: "fix/login" }), wt(`${OWN}/gone`, { branch: "gone", exists: false })];
    const m = menu({ worktrees: list, offered: true, own: true });
    expect(m.lines).toEqual(["✓ Own worktree", "main Main checkout", "fix/login", "gone Folder missing", "New worktree…", "Work on a pull request…"]);
    // A folder that's gone can't be picked, only removed; the main checkout can't be removed.
    expect(m.items.map((b) => Boolean(b.props.disabled))).toEqual([false, false, false, true, false, false]);
    expect(m.buttons.filter((b) => String(b.props.class).includes("wt-remove")).map((b) => b.props["aria-label"])).toEqual(["Remove worktree fix/login", "Remove worktree gone"]);
    m.items[2]!.props.onClick();
    m.items[0]!.props.onClick();
    expect(m.did).toEqual([`${OWN}/fix-login`, "own"]);
    // The folder itself picked; an older server, which offers no worktree of its own.
    expect(menu({ worktrees: list, offered: true }).lines.slice(0, 2)).toEqual(["Own worktree", "✓ main Main checkout"]);
    expect(menu({ worktrees: list }).lines[0]).toBe("✓ main Main checkout");
});

test("the Branch menu searches once there are many; while it lists them, or can't, it says so and offers nothing on them", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => wt(i ? `${OWN}/w${i}` : "/home/me/app", { branch: i ? `w${i}` : "main", main: !i }));
    expect(menu({ worktrees: many(8) }).search).toBe(0);
    expect(menu({ worktrees: many(9) }).search).toBe(1);
    // Hundreds: every one is there.
    expect(menu({ worktrees: many(300) }).items).toHaveLength(300 + 2);
    const loading = menu({ offered: true, own: true });
    expect(loading.lines).toEqual(["✓ Own worktree"]);
    expect(text(loading.tree)).toContain("Loading worktrees…");
    const failed = menu({ worktrees: [], error: "Git isn't installed" });
    expect(failed.items).toHaveLength(0);
    expect(text(failed.tree)).toContain("Git isn't installed");
});

// ---- What a worktree of its own starts from ------------------------------------------------------------

const NOW = 1_800_000_000_000, HOUR = 3_600_000;
const MAIN: UsualStart = { name: "main", note: "Current branch", is: "refs/heads/main" };
const branches: GitBranchList = {
    current: "main", main: "origin/main",
    local: [{ name: "feat/new", at: NOW - HOUR, upstream: "origin/feat/new", synced: true }, { name: "main", at: NOW - 5 * HOUR, upstream: "origin/main" }, { name: "old", at: NOW - 60 * HOUR }],
    remote: [{ name: "origin/main", at: NOW - 2 * HOUR }, { name: "origin/feat/new", at: NOW - HOUR }, { name: "origin/theirs", at: NOW - 3 * HOUR }],
};
const lines = (list: GitBranchList | undefined, usual = MAIN) => startRows(list, usual, NOW).map((r) => [r.name, r.note, r.ref]);

test("what a worktree can start from: the usual first, the repository's main branch, then the last committed to; a remote's only where it differs", () => {
    expect(lines(branches)).toEqual([
        ["main", "Current branch", undefined],
        ["origin/main", "2h", "refs/remotes/origin/main"],
        ["feat/new", "1h", "refs/heads/feat/new"],
        ["origin/theirs", "3h", "refs/remotes/origin/theirs"],
        ["old", "2d", "refs/heads/old"],
    ]);
    // On another branch: that one first, then main and the remote's.
    expect(lines({ ...branches, current: "feat/new" }, { name: "feat/new", note: "Current branch", is: "refs/heads/feat/new" }).map((l) => l[0])).toEqual(["feat/new", "main", "origin/main", "origin/theirs", "old"]);
    // Set to start from the remote's main branch: the folder's own is a pick.
    expect(lines(branches, { name: "origin/main", note: "Default", is: "refs/remotes/origin/main" }).slice(0, 2)).toEqual([["origin/main", "Default", undefined], ["main", "Current branch", "refs/heads/main"]]);
    // On no branch, in a folder that has a branch's name: both.
    expect(lines({ ...branches, current: undefined }, { name: "old", note: "Current commit" }).filter((l) => l[0] === "old")).toEqual([["old", "Current commit", undefined], ["old", "2d", "refs/heads/old"]]);
    // A remote that doesn't say which is its main branch: main or master.
    const other = { ...branches, main: undefined, current: "feat/new" }, feat = { name: "feat/new", note: "Current branch", is: "refs/heads/feat/new" };
    expect(lines(other, feat).map((l) => l[0]).slice(0, 3)).toEqual(["feat/new", "main", "origin/main"]);
    // Not listed yet, or no commit: the usual alone.
    expect(lines(undefined)).toEqual([["main", "Current branch", undefined]]);
    expect(lines({ local: [], remote: [] })).toHaveLength(1);
    // A remote's branch that isn't listed apart is found by its name.
    const rows = startRows(branches, MAIN, NOW);
    expect(findStart(rows, "origin feat").map((r) => r.name)).toEqual(["feat/new"]);
    expect(findStart(rows, "MAIN").map((r) => r.name)).toEqual(["main", "origin/main"]);
    expect(findStart(rows, "nope")).toEqual([]);
    // The usual one's too.
    expect(findStart(startRows({ ...branches, current: "feat/new" }, { name: "feat/new", note: "Current branch", is: "refs/heads/feat/new" }, NOW), "origin/feat/new").map((r) => r.name)).toEqual(["feat/new"]);
    // Committed in the same second as its upstream, at another commit: both.
    expect(lines({ local: [{ name: "x", at: NOW - HOUR, upstream: "origin/x" }], remote: [{ name: "origin/x", at: NOW - HOUR }] }).map((l) => l[0])).toEqual(["main", "x", "origin/x"]);
});

function startMenu(o: { branches?: GitBranchList; error?: string; value?: string }) {
    const picked: unknown[] = [];
    const StartMenu = componentCode("StartMenu", {
        node, React: { Fragment: "Fragment" },
        Show: (p: any) => (p.when ? p.children : p.fallback),
        For: (p: any) => (p.each?.length ? p.each.map((x: unknown, i: number) => p.children(x, () => i)) : p.fallback),
        createSignal: (v: unknown) => [() => v, () => undefined], createMemo: (f: (was: unknown) => unknown, was: unknown) => () => f(was), createEffect: () => undefined,
        on: (deps: () => unknown, f: (v: unknown) => unknown) => () => f(deps()),
        Menu: (p: any) => ({ tag: "Menu", props: p, children: [p.children] }),
        Check: "Check", Search: "Search", startRows, findStart, openNoProject: () => undefined,
    }, undefined, "HomeMenus");
    const tree = StartMenu({ open: true, anchor: () => undefined, onClose: () => undefined, usual: MAIN, ...o, onPick: (r?: string) => picked.push(r) });
    const items = elements(tree, "button");
    return { tree, picked, items, ticked: items.filter((b) => b.props["aria-selected"]).map((b) => b.props.title), search: elements(tree, "input").length };
}

test("the Starts from menu ticks what's picked, and says so while it lists the branches or can't", () => {
    const m = startMenu({ branches });
    expect(m.ticked).toEqual(["main"]);
    m.items[1]!.props.onClick();
    m.items[0]!.props.onClick();
    expect(m.picked).toEqual(["refs/remotes/origin/main", undefined]);
    expect(startMenu({ branches, value: "refs/heads/old" }).ticked).toEqual(["old"]);
    const loading = startMenu({});
    // The search is there from the start: what's typed meanwhile isn't lost.
    expect([loading.items.length, loading.search, text(loading.tree).includes("Loading branches…")]).toEqual([1, 1, true]);
    expect(text(startMenu({ error: "Git isn't installed" }).tree)).toContain("Git isn't installed");
});

// ---- What the server says ---------------------------------------------------------------------------

const iso = isolate();
const { startServer } = await import("../src/server/server");
const { gitEnv } = await import("../src/util/git");
const TOKEN = "home-menus-token-0123456789";
const root = realpathSync(tempDir("cavvy-home-menus-"));
let srv: Awaited<ReturnType<typeof startServer>>;
let ws: WebSocket;
let seq = 0;
const replies = new Map<number, (m: any) => void>();
const call = async <T>(method: string, params: unknown): Promise<T> => {
    const id = ++seq;
    const msg = await new Promise<any>((r) => { replies.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
    return msg.result;
};
const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env: gitEnv(), stderr: "pipe" });
    if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};
const app = join(root, "app");
const trees = Array.from({ length: 20 }, (_, i) => join(app, ".claude", "worktrees", `w${i}`));

beforeAll(async () => {
    mkdirSync(app);
    git(app, "init", "-q", "-b", "main");
    git(app, "commit", "-q", "--allow-empty", "-m", "x");
    for (const t of trees) git(app, "worktree", "add", "-q", "--detach", t);
    const plain = ["one", "two"].map((n) => join(root, n));
    for (const p of plain) mkdirSync(p);
    mkdirSync(iso.home, { recursive: true });
    // Twenty worktrees of one project used last, then two other projects.
    writeFileSync(join(iso.home, "gui.json"), JSON.stringify({ recent: [...trees, ...plain].map((path, i) => ({ path, at: Date.now() - i * 1000 })) }));
    srv = await startServer({ token: TOKEN });
    ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { protocols: ["cavvy.v1", `auth.${TOKEN}`] } as any);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    ws.onmessage = (m) => { const msg = JSON.parse(String(m.data)); if (msg.id) { replies.get(msg.id)?.(msg); replies.delete(msg.id); } };
}, 60_000);

afterAll(async () => {
    ws?.close();
    await srv?.stop();
    iso.cleanup();
});

test("many worktrees of one project don't push the other projects out of the recent ones", async () => {
    const list = await call<ProjectInfo[]>("projects.recent", {});
    expect(list.filter((p) => p.project === app).map((p) => p.path)).toEqual(trees.slice(0, 16));
    expect(recentProjects(list).map((p) => p.path)).toEqual([app, join(root, "one"), join(root, "two")]);
});

test("what a new worktree starts from is said when it isn't the folder's own commit", async () => {
    const inspect = () => call<ProjectInfo>("projects.inspect", { path: trees[0]! });
    expect(await inspect()).toMatchObject({ git: true, project: app });
    expect((await call<ProjectInfo>("projects.inspect", { path: join(root, "one") })).project).toBe(join(root, "one"));
    expect((await inspect()).worktreeFrom).toBeUndefined();
    writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ worktree: { baseRef: "fresh" } }));
    // No remote: it starts from the folder's commit, as before.
    expect((await inspect()).worktreeFrom).toBeUndefined();
    git(app, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(app, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect((await inspect()).worktreeFrom).toBe("origin/main");
});

test("the branches come with the remote's main one, and whether each is where its upstream is", async () => {
    git(app, "branch", "feat/one");
    // Its upstream is another commit, made in the same second.
    git(app, "remote", "add", "origin", "https://example.com/app.git");
    git(app, "branch", "--set-upstream-to", "origin/main", "main");
    const synced = async () => (await call<GitBranchList>("git.branches", { cwd: app })).local.find((b) => b.name === "main");
    expect(await synced()).toMatchObject({ upstream: "origin/main", synced: true });
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: app }).stdout.toString().trim();
    git(app, "commit", "-q", "--amend", "--allow-empty", "-m", "another");
    expect(await synced()).toMatchObject({ upstream: "origin/main" });
    expect((await synced())!.synced).toBeUndefined();
    git(app, "reset", "-q", "--soft", head);
    const list = await call<GitBranchList>("git.branches", { cwd: trees[0]! });
    expect(list.main).toBe("origin/main");
    expect(list.current).toBeUndefined();
    expect(list.local.map((b) => b.name).sort()).toEqual(["feat/one", "main"]);
    expect(list.remote.map((b) => b.name)).toEqual(["origin/main"]);
});
