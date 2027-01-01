import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import type { PageRow } from "../mobile/core/src/page";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
let handle: typeof machine.engine.handle;
beforeAll(async () => {
    machine = await startMachine();
    handle = machine.engine.handle;
}, 60_000);
afterEach(() => {
    phone?.end();
    machine.engine.handle = handle;
});
afterAll(() => machine?.stop());

const page = () => phone.views.get("commit");
const row = (id: string) => [...page().sections.flatMap((s: any) => s.rows), ...page().buttons].find((r) => r.id === id) as PageRow;
function press(id: string, extra = {}) {
    const [name, params] = row(id).do!;
    return phone.run(name, { ...params, ...extra });
}
const edit = (text: string) => press("message", { text });
const sheet = () => phone.views.get("sheets")?.up.find((s: any) => s.page === "commit");
const open = async (params = { id: machine.session }) => {
    phone.tell("open", "commit", "page:commit", JSON.stringify(params));
    await until(() => page() && !page().loading);
};
async function start(sessionShown = false) {
    const calls: { name: string; p: any }[] = [];
    const wait = new Map<string, Promise<void>>();
    let drafts = 0;
    machine.engine.handle = async (client, name, raw) => {
        if (!["session.gitChanges", "session.gitCommit", "session.gitCommitMessage", "session.gitBranchName"].includes(name)) {
            return handle.call(machine.engine, client, name, raw);
        }
        calls.push({ name, p: raw });
        await wait.get(name);
        if (name === "session.gitCommit") throw new Error("Hook failed");
        if (name === "session.gitCommitMessage") return { message: "Draft " + ++drafts, model: "mock:small" } as never;
        if (name === "session.gitBranchName") return { branch: "suggested", model: "mock:small" } as never;
        const file = (path: string) => ({ path, added: 1, removed: 0, change: "modified", hunks: [] });
        return {
            scope: (raw as { scope: string }).scope, repo: true, sessionShown, bases: [], more: 0,
            head: { branch: "private", branchToken: "git:head" }, defaultBase: "origin/private",
            files: (raw as { scope: string }).scope === "branch" ? [file("branch-only")] : [file("readme"), { ...file("private"), pathToken: "git:file" }, { ...file("dir"), kind: "folder" }, { ...file("sub"), kind: "repo" }],
        } as never;
    };
    phone = startPhone(machine);
    const id = machine.session;
    await until(() => phone.views.get("list")?.rows?.length);
    phone.tell("open", "sheets", "sheets", "{}");
    phone.tell("open", "session", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length && !phone.views.get("session").busy);
    return {
        calls: (name: string) => calls.filter((c) => c.name === name).map((c) => c.p),
        hold(name: string) {
            const pending = Promise.withResolvers<void>();
            wait.set(name, pending.promise);
            return () => pending.resolve();
        },
    };
}

test("typing, changing files or reopening during Generate wins over a late draft", async () => {
    const server = await start();
    await open();
    expect(server.calls("session.gitChanges").at(-1)).toMatchObject({ scope: "uncommitted", summary: true });
    expect(page().sections.at(-1).rows.map((r: PageRow) => r.id)).toEqual(["readme", "git:file"]);
    await edit("First");
    for (const change of ["text", "files", "reopen"]) {
        const release = server.hold("session.gitCommitMessage");
        const pending = press("generate");
        expect(row("go").off).toBe(true);
        if (change === "reopen") {
            phone.tell("close", "commit");
            await open();
        } else if (change === "files") await press("readme");
        if (change !== "files") await edit("New words");
        release();
        await pending;
        expect(row("message").value).toBe("New words");
        expect(page().sections[0].foot).toBe(change === "reopen" ? undefined : "Changed while generating. Generate again.");
    }
    for (const [i, text] of ["fix", "fi", "fix"].entries()) await press("message", { text, edit: i + 1 });
    expect(row("message").ack).toBe(3);
    await press("generate");
    await press("generate");
    expect(row("message")).toMatchObject({ value: "Draft 5", ack: 3 });
    await press("undo");
    expect(row("message")).toMatchObject({ value: "fix", ack: 3 });
    expect(row("undo")).toBeUndefined();
}, 15_000);

test("late branch suggestions, redacted paths, a repeated tap and a failed hook preserve the intended commit", async () => {
    const server = await start();
    await open();
    await edit("My message");
    await press("readme");
    const release = server.hold("session.gitBranchName");
    const naming = press("new", { on: true });
    await press("name", { text: "my-branch" });
    release();
    await naming;
    expect(row("name").value).toBe("my-branch");
    const finish = server.hold("session.gitCommit");
    const first = press("go");
    await press("go");
    finish();
    await first;
    expect(server.calls("session.gitCommit")).toEqual([{
        id: machine.session, expectedHead: { branchToken: "git:head", detached: false }, newBranch: "my-branch",
        paths: [], pathTokens: ["git:file"], message: "My message",
    }]);
    expect(row("error").label).toContain("Hook failed");
    expect(row("message").value).toBe("My message");
    expect(row("readme").on).toBe(false);
    expect(row("go").off).toBe(false);
}, 15_000);

test("Commit from This session reads one summary and keeps the snapshot out of the sheet request", async () => {
    const server = await start(true);
    const id = machine.session;
    phone.tell("open", "changes", "changes", JSON.stringify({ id }));
    await until(() => phone.views.get("changes")?.title === "This session" && phone.views.get("changes")?.foot?.commit);
    const n = () => server.calls("session.gitChanges").filter((x) => x.scope === "uncommitted" && x.summary).length;
    const before = n();
    const release = server.hold("session.gitChanges");
    const first = phone.run("changes.ask", { id });
    await phone.run("changes.ask", { id });
    release();
    await first;
    expect(sheet().params).toEqual({ id });
    await open(sheet().params);
    expect(row("readme").on).toBe(true);
    expect(n()).toBe(before + 1);
}, 15_000);

test("a summary that arrives after leaving the chat cannot open Commit", async () => {
    const server = await start(true);
    const id = machine.session;
    phone.tell("open", "changes", "changes", JSON.stringify({ id }));
    await until(() => phone.views.get("changes")?.title === "This session" && phone.views.get("changes")?.foot?.commit);
    const release = server.hold("session.gitChanges");
    const n = server.calls("session.gitChanges").length;
    const first = phone.run("changes.ask", { id });
    await until(() => server.calls("session.gitChanges").length > n);
    await phone.run("leave", {});
    release();
    await first;
    expect(sheet()).toBeUndefined();
}, 15_000);

test("leaving a commit sheet doesn't hide a later failure or change another sheet", async () => {
    const server = await start();
    phone.tell("open", "toasts", "toasts", "{}");
    await open();
    await edit("First");
    const release = server.hold("session.gitCommit");
    const first = press("go");
    phone.tell("close", "commit");
    await phone.run("sheet.away", { page: "commit" });
    await open();
    await edit("New");
    release();
    await first;
    expect(row("message").value).toBe("New");
    expect(row("error")).toBeUndefined();
    expect(phone.views.get("toasts").some((t: any) => t.text.includes("Hook failed"))).toBe(true);
}, 15_000);

test("a held message lets Git work, but a live CLI task blocks even a Commit tap from before it started", async () => {
    const server = await start();
    const id = machine.session;
    phone.tell("open", "changes", "changes", JSON.stringify({ id }));
    const foot = () => phone.views.get("changes")?.foot;
    await until(() => foot()?.commit);
    const socket = [...phone.sockets].find(([, w]) => !w.watch && !w.lane)![0];
    let seq = 10_000;
    const patch = (patch: object) => phone.tell("socket", socket, "message", JSON.stringify({ event: { type: "session.ops", sessionId: id, ops: [{ op: "state", patch }], seq: ++seq } }));
    patch({ queued: ["later"], queueIds: [1], queuedModes: null });
    await until(() => !foot()?.commit);
    expect(foot().push).toBe(false);
    patch({ queuedModes: ["held"] });
    await until(() => foot()?.commit);
    expect(foot().push).toBe(true);
    patch({ queued: ["later", "next"], queueIds: [1, 2], queuedModes: ["held", "turn"] });
    await until(() => !foot()?.push);
    await phone.run("changes.ask", { id });
    expect(sheet()).toBeUndefined();
    patch({ queuedModes: ["held", "held"] });
    await until(() => foot()?.commit);
    await phone.run("changes.ask", { id });
    await open(sheet().params);
    await edit("Keep this");
    expect(row("go").off).toBe(false);
    const task = { id: "task", kind: "shell", label: "Build", provider: "claude-code", status: "running", startedAt: 1, stoppable: true };
    patch({ backgroundTasks: [task] });
    await until(() => row("go").off);
    expect(foot()).toMatchObject({ push: false, commit: false });
    await press("go");
    expect(server.calls("session.gitCommit")).toHaveLength(0);
    patch({ backgroundTasks: [{ ...task, status: "done" }, { ...task, id: "watch", kind: "monitor" }] });
    await until(() => !row("go").off);
    expect(row("message").value).toBe("Keep this");
    expect(foot()).toMatchObject({ push: true, commit: true });
}, 15_000);

test("Commit can't pick up the previous scope's files during a refresh", async () => {
    const server = await start();
    const id = machine.session;
    phone.tell("open", "changes", "changes", JSON.stringify({ id }));
    const changes = () => phone.views.get("changes");
    await until(() => changes()?.foot?.commit);
    await phone.run("changes.scope", { id, scope: "branch" });
    await until(() => changes()?.files?.[0]?.name === "branch-only");
    const release = server.hold("session.gitChanges");
    await phone.run("changes.scope", { id, scope: "uncommitted" });
    try {
        expect(changes().busy).toBe(true);
        expect(changes().foot.commit).toBe(false);
        await phone.run("changes.ask", { id });
        expect(sheet()).toBeUndefined();
    } finally { release(); }
    await until(() => changes()?.foot?.commit);
    await phone.run("changes.ask", { id });
    expect(sheet().params.paths).toEqual(["readme", "git:file"]);
}, 15_000);
