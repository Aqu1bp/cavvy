// What the diff reader, its rail and the title bar's count ask the server for, opened together (gui-changes-shared.test.ts).
import assert from "node:assert/strict";
import { createRoot, createSignal } from "../../gui/node_modules/solid-js/dist/solid.js";
import { Socket } from "../helpers/gui-socket";

Object.assign(globalThis, {
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), {
        hidden: false,
        visibilityState: "visible",
        documentElement: { dataset: {}, style: { setProperty() {} } },
    }),
});

const { start, rpc, openSession } = await import("../../gui/src/state/app");
const { useChanges, useFolderChanges, useGitChanges, refreshGitChanges } = await import("../../gui/src/state/changes");
const snapshot = { seq: 0, state: { id: "session", cwd: "/project", filesChanged: 1, busy: false }, turns: [], agents: [] };
const hunk = { oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ t: "add", text: "x", b: 1 }] };
const whole = { files: [{ path: "file.ts", status: "modified", change: "modified", added: 1, removed: 0, hunks: [hunk] }], added: 1, removed: 0, tracked: true, repo: true, scope: "uncommitted", bases: [], more: 0 };
const asked: Record<string, unknown>[] = [];
const held: (() => void)[] = [];

const edits: ((added: number) => void)[] = [];
class ServerSocket extends Socket {
    send(raw: string) {
        super.send(raw);
        const { id, method, params } = JSON.parse(raw);
        const reply = (result: unknown) => queueMicrotask(() => this.message({ id, result }));
        if (method === "hello" || method === "settings.get") reply({});
        else if (method === "sessions.lists") reply({ sessions: [], archived: [], seq: 0 });
        else if (["projects.recent", "providers.list", "models.list"].includes(method)) reply([]);
        else if (method === "session.open") reply(structuredClone(snapshot));
        else if (method === "session.changes") {
            edits.push((added) => reply({ tracked: true, files: [], added, removed: 0 }));
        } else if (method === "session.gitChanges") {
            asked.push(params);
            // Answered once the test lets it: the views all ask while the first answer is on its way.
            held.push(() => reply(params.summary ? { ...whole, files: whole.files.map((f) => ({ ...f, hunks: [] })) } : whole));
        } else if (method === "session.shown" || method === "keybindings.get" || method === "themes.list" || method === "limits.get" || method === "served.get" || method === "app.update.get") reply(null);
        else throw new Error(`Unexpected RPC: ${method}`);
    }
}

globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
Object.assign(rpc, { credentials: async () => ({ url: "ws://test", token: "test" }) });
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
let dispose: (() => void) | undefined;

try {
    start();
    await settle();
    Socket.instances[0]!.open();
    await settle();
    const handle = await openSession("session");
    const [pane, rail, chip] = createRoot((cleanup) => {
        dispose = cleanup;
        return [useGitChanges(() => handle), useGitChanges(() => handle), useGitChanges(() => handle, undefined, undefined, undefined, undefined, undefined, { summary: true })] as const;
    });
    await settle();
    // Opened together on the same state: one answer for the two that show lines (on this computer, all of them), and
    // the count's own, without lines.
    assert.equal(asked.length, 2);
    assert.equal(asked[0]!.summary, undefined);
    assert.equal(asked[0]!.lines, undefined);
    assert.equal(asked[1]!.summary, true);
    for (const go of held.splice(0)) go();
    await settle();
    await settle();
    assert.deepEqual(pane[0](), whole);
    assert.deepEqual(rail[0](), whole);
    assert.deepEqual(chip[0]()?.files.map((f: { path: string }) => f.path), ["file.ts"]);
    dispose?.();

    // The count alone: asked for without lines.
    asked.length = 0;
    const [count] = createRoot((cleanup) => {
        dispose = cleanup;
        return [useGitChanges(() => handle, undefined, undefined, undefined, undefined, undefined, { summary: true })] as const;
    });
    await settle();
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.summary, true);
    for (const go of held.splice(0)) go();
    await settle();
    await settle();
    assert.deepEqual(count[0]()?.files[0]?.hunks, []);
    dispose?.();

    const [visible, show] = createSignal(true);
    const [selected, select] = createSignal(handle);
    const [first, second] = createRoot((cleanup) => {
        dispose = cleanup;
        return [useChanges(selected, visible)[0], useChanges(selected, visible)[0]];
    });
    await settle();
    assert.equal(edits.length, 1, "the panel and header share the session's edit record");
    edits[0]!(1);
    await settle();
    assert.equal(first()?.added, 1);
    assert.equal(second()?.added, 1);
    handle.set("state", "edits", 2);
    handle.set("state", "edits", 3);
    refreshGitChanges();
    assert.equal(edits.length, 2, "one read at a time");
    edits[1]!(2);
    await settle();
    assert.equal(first()?.added, 1, "the superseded reply never replaces the displayed changes");
    assert.equal(edits.length, 3, "catch up once");
    edits[2]!(3);
    await settle();
    assert.equal(first()?.added, 3);
    assert.equal(second()?.added, 3);
    window.dispatchEvent(new Event("focus"));
    assert.equal(edits.length, 4);
    const other = { ...handle, id: "other" };
    select(other);
    assert.equal(first(), undefined, "the new session has no answer yet");
    assert.equal(edits.length, 5);
    edits[4]!(5);
    edits[3]!(4);
    await settle();
    assert.equal(second()?.added, 5);
    show(false);
    refreshGitChanges();
    assert.equal(edits.length, 5);
    show(true);
    assert.equal(edits.length, 6);
    edits[5]!(6);
    await settle();
    assert.equal(first()?.added, 6);
    handle.set("state", "edits", 7);
    handle.set("state", "edits", 8);
    dispose?.();
    edits[6]!(7);
    await settle();
    assert.equal(edits.length, 7, "a queued read needs a live reader");

    asked.length = 0;
    const summary = createRoot((cleanup) => {
        dispose = cleanup;
        return useFolderChanges(() => handle);
    });
    assert.equal(asked[0]!.scope, "uncommitted");
    assert.equal(asked[0]!.summary, true);
    held.shift()!();
    await settle();
    assert.equal(summary.changes()?.count, 1);
    handle.set("state", "ownBranch", true);
    assert.equal(asked[1]!.scope, "branch");
    const work = { path: "/there", branch: "topic" };
    handle.set("state", "workingIn", work);
    assert.equal(summary.workingIn(), "/there");
    assert.equal(summary.changes(), undefined, "a stale count is hidden during the switch");
    assert.equal(asked[2]!.scope, "session");
    assert.equal(asked[2]!.worktree, "/there");
    for (const go of held.splice(0)) go();
    await settle();
    assert.equal(summary.changes()?.count, 1);
    handle.set("state", "workedIn", { ...work, owned: true });
    assert.equal(asked[3]!.scope, "branch");
    assert.equal(asked[3]!.worktree, "/there");
    assert.equal(edits.length, 7, "Git and worktree counts never read the plain folder record");
    for (const go of held.splice(0)) go();
    await settle();
} finally {
    dispose?.();
}
process.exit(0);
