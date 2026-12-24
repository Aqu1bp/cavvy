// Run in a child process so these GUI mocks cannot leak into other tests.
import { mock } from "bun:test";
import { strict as assert } from "node:assert";
import { createRoot } from "../../gui/node_modules/solid-js/dist/solid.js";
import { createComposerDraft } from "../../gui/src/lib/composer-draft";
import { pastedText, readAttachment, type Attachment } from "../../gui/src/lib/attachments";
import { RpcError } from "../../gui/src/lib/rpc";

const accepted: { id: string; text: string }[] = [];
const notices: { text: string; action?: { run: () => void } }[] = [];
const errors: unknown[] = [];
/** Whether an editor here opens the session's files: not when it's on a server (state/app.ts editorReaches). */
let editorHere = true;
const panelFiles: unknown[][] = [];
const calls: { method: string; params: any }[] = [];
const app = { activeId: "original" as string | undefined, homeCwd: "/project", settings: { model: "mock:model" as string | undefined }, homeMode: "default" };
let failure: unknown = new RpcError("Unknown command /oops", "unknown_command");
let created = 0;
/** Where the last session made from Home was asked for, and in which mode (actions.ts send). */
let createdAt: { mode?: string } | undefined;
/** What the session's own worktree was asked to start from, and Home's pick of it. */
let createdFrom: string | undefined;
let picked: string | undefined;
let commandFailure: unknown;
let pendingSend: Promise<void> | undefined;
const rpc = { call: async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "commands.list") {
        if (commandFailure) throw commandFailure;
        return [];
    }
    if (failure) throw failure;
    await pendingSend;
    return { queued: false };
} };
const noop = () => {};
const contextOpenings: boolean[] = [];
const mcpOpenings: { focus?: string }[] = [];
function mount(key: string) {
    return createRoot((dispose) => ({ ...createComposerDraft(() => key), dispose }));
}
let composer: ReturnType<typeof mount> | undefined;
function submit() {
    const draft = composer!;
    const submitted = draft.capture();
    return send(submitted.draft.text, submitted.draft.attachments, {
        sent: () => draft.clearSent(submitted),
        accepted: (id) => accepted.push({ id, text: submitted.draft.text }),
    }).then((ok) => { if (ok) draft.clearSent(submitted, ok === "command"); return ok; });
}
mock.module("../../gui/src/state/app", () => ({
    app, rpc, rpcFor: () => rpc, modelsFor: () => app.models, providersFor: () => app.providers, limitsFor: () => app.limits, refreshModelsFor: noop, connFor: () => app.conn, awayMachine: () => undefined, overLink: () => false, editorReaches: () => editorHere, openFileLabel: () => "Open in editor", machineFor: () => undefined, homeCwdAfter: () => app.homeCwd, awayUnopened: () => false, homeHere: () => {}, homeOnMachine: () => false, homeModeOf: () => app.homeMode, homeShownMode: () => "plan", homeAt: () => ({}), homeDraftKey: () => "home", homeKey: (path: string, on?: string) => `${on ?? ""}\n${path}`, asksOwnWorktree: () => true, unmadeWorktree: noop, startPicked: () => picked, clearHomeChoice: (_cwd: string, _on: unknown, sent: { start?: string }) => { assert.equal(app.activeId, "created"); if (sent.start === picked) picked = undefined; }, startGone: noop, setHomeDirect: () => {}, setHomeMaking: () => {}, setHomeAwayMode: () => false, updateHomeSettings: () => undefined, homeOn: () => undefined, homeSettings: () => app.settings, reportError: (e: unknown) => errors.push(e),
    toast: (text: string, _level: string, action: any) => notices.push({ text, action }),
    createSession: async (_cwd: string, at: { mode?: string }, own?: { from?: string }) => { created++; createdAt = at; createdFrom = own?.from; return { id: "created" }; }, setApp: (key: string, value: any) => {
        Object.assign(app, { [key]: value });
        if (key === "activeId" && composer) {
            composer.dispose();
            composer = mount(value ?? "home");
        }
    },
    activate: noop, agentReady: async () => {}, dropHandle: noop, rowOf: noop, forkMakingOf: () => undefined, forkSession: noop, handleFor: () => ({ view: { state: { cwd: "/srv/project" } } }), importCliSession: noop, markSeen: noop, noModel: () => false, refreshModels: noop, refreshProjects: noop,
    refreshProviders: noop, refreshSessions: noop, refreshSettings: noop, requestTrust: noop, revealBackground: noop, serversUi: noop,
}));
// No servers here: the window is on this computer.
mock.module("../../gui/src/lib/platform", () => ({ copyText: noop, pickFolder: noop, machine: undefined, isPhone: false, electron: undefined }));
mock.module("../../gui/src/state/prefs", () => ({ prefs: {}, setPrefs: noop }));
mock.module("../../gui/src/state/ui", () => ({
    setContextCardOpen: (open: boolean) => contextOpenings.push(open),
    setMcpOpen: (value: { focus?: string }) => mcpOpenings.push(value),
    ...Object.fromEntries([
        "focusOutOfPanel", "requestComposerFocus", "setAgentFocus", "setArchiveRequest", "setFolderPickerOpen", "setModePickerOpen",
        "setModelPickerOpen", "review", "setReview", "setRewindOpen", "setInspectorPane", "setAskSideChat", "setSettingsTab", "setPanelFull", "railOpen", "setRailOpen", "freeRail",
    ].map((name) => [name, noop])),
    shellLayout: () => ({ railMode: "dock" }),
    splitActions: {},
}));
mock.module("../../gui/src/state/file-panel", () => ({ projectKey: (...a: unknown[]) => a, openPanelFile: (...a: unknown[]) => panelFiles.push(a) }));
const { send, handOver, openInEditor } = await import("../../gui/src/state/actions");
/** Each hand-over of the new-session screen's pages (BrowserPane's hook). */
const carried: unknown[][] = [];
handOver.pages = async (...a) => void carried.push(a);
const textFile = "# attached notes\n";
const pdf = "%PDF-1.4\n%%EOF\n";
const longPaste = "pasted line\n".repeat(101);
const attachments: Attachment[] = [
    { kind: "image", size: 10, name: "image", mediaType: "image/png", data: "image-data" },
    await readAttachment(new File([textFile], "notes.md"), []),
    await readAttachment(new File([pdf], "report.pdf"), []),
    pastedText(longPaste, []),
];
const wire = {
    images: [{ mediaType: "image/png", data: "image-data" }],
    files: [
        { name: "notes.md", data: btoa(textFile) },
        { name: "report.pdf", data: btoa(pdf) },
        { name: "Pasted text", data: btoa(longPaste), pasted: true },
    ],
};
const newerAttachments = [...attachments, pastedText("new paste\n".repeat(101), attachments)];
let sent = 0;
assert.equal(await send("/oops", attachments, { sent: () => sent++ }), false);
assert.equal(errors.length, 0);
assert.equal(notices[0]?.text, "Unknown command /oops");
assert.equal(sent, 0);

// A retry targets the original session and preserves the original attachments.
app.activeId = "another";
failure = undefined;
notices[0]!.action!.run();
await Bun.sleep(0);
assert.equal(sent, 1);
assert.deepEqual(calls.at(-1), { method: "session.send", params: {
    id: "original", text: "/oops", ...wire, literal: true,
} });

failure = new RpcError("Disconnected", "disconnected");
assert.equal(await send("/oops"), false);
// The message is back in the box: a notice that goes by itself, not an error that stays once the link is back.
assert.deepEqual(errors, []);
assert.deepEqual(notices.slice(1), [{ text: "Connection lost. It may not have been sent.", action: undefined }]);

// Home checks before creating a session. Exercise actual drafts and cleanup,
// including typing while a literal retry's RPC is still pending.
for (const recovery of ["literal", "corrected", "newer-text", "newer-files"] as const) {
    app.activeId = undefined;
    composer = mount("home");
    composer.setText("/oops");
    composer.setAttachments(attachments);
    const before = created;
    failure = undefined;
    commandFailure = new RpcError("Unknown command /oops", "unknown_command");
    calls.length = 0;
    assert.equal(await submit(), false);
    assert.equal(app.activeId, undefined);
    assert.equal(created, before);
    assert.deepEqual(calls, [{ method: "commands.list", params: { cwd: "/project", command: "oops" } }]);
    assert.equal(composer.text(), "/oops");
    assert.equal(composer.attachments(), attachments);
    assert.equal(notices.at(-1)?.text, "Unknown command /oops");
    if (recovery === "corrected") {
        composer.setText("corrected message");
        assert.equal(await submit(), true);
    } else {
        const pending = Promise.withResolvers<void>();
        pendingSend = pending.promise;
        notices.at(-1)!.action!.run();
        await Bun.sleep(0);
        assert.equal(app.activeId, undefined);
        if (recovery === "newer-text") composer.setText("newer draft");
        if (recovery === "newer-files") composer.setAttachments(newerAttachments);
        pending.resolve();
        await Bun.sleep(0);
        pendingSend = undefined;
    }
    assert.equal(created, before + 1);
    assert.equal(app.activeId, "created");
    assert.deepEqual(calls.at(-1), { method: "session.send", params: {
        id: "created", text: recovery === "corrected" ? "corrected message" : "/oops",
        ...wire,
        literal: recovery === "corrected" ? undefined : true,
    } });
    assert.deepEqual(accepted.at(-1), { id: "created", text: recovery === "corrected" ? "corrected message" : "/oops" });
    // The active session is empty; only newer unsent work remains on Home.
    assert.equal(composer.text(), "");
    composer.dispose();
    composer = mount("home");
    assert.equal(composer.text(), recovery === "newer-text" ? "newer draft" : recovery === "newer-files" ? "/oops" : "");
    assert.deepEqual(composer.attachments(), recovery === "newer-files" ? newerAttachments : recovery === "newer-text" ? attachments : []);
    composer.setText("");
    composer.setAttachments([]);
    composer.dispose();
    composer = undefined;
}

// The server remains authoritative if its command list changes after preflight.
app.activeId = undefined;
composer = mount("home");
composer.setText("/oops");
composer.setAttachments(attachments);
commandFailure = undefined;
failure = new RpcError("Unknown command /oops", "unknown_command");
picked = "refs/heads/release";
const before = created;
carried.length = 0;
assert.equal(await submit(), false);
assert.equal(created, before + 1);
// The session is made but its message refused: Home keeps its pages with its draft.
assert.deepEqual(carried, []);
// Asked for in the mode Home shows (homeShownMode), not left to the server: it starts in it.
assert.equal(createdAt?.mode, "plan");
// And from the branch picked there, which stays picked until its message is taken: then the next one is the usual.
assert.equal(createdFrom, "refs/heads/release");
assert.equal(picked, "refs/heads/release");
assert.equal(app.activeId, undefined);
assert.equal(composer.text(), "/oops");
assert.equal(composer.attachments(), attachments);
failure = undefined;
notices.at(-1)!.action!.run();
await Bun.sleep(0);
assert.equal(created, before + 1);
assert.equal(app.activeId, "created");
assert.equal(picked, undefined);
// Accepted: the pages go with it, from the folder it was sent from.
assert.deepEqual(carried, [["created", "/project", undefined]]);
composer.dispose();
composer = mount("home");
assert.equal(composer.text(), "");
assert.deepEqual(composer.attachments(), []);
composer.dispose();
composer = undefined;

// Home leaves provider resolution to the server, including project overrides
// and the no-settings default; an uninitialized Claude workspace passes there.
for (const model of ["claude-code:default", undefined, "mock:model"]) {
    app.activeId = undefined;
    app.settings.model = model;
    calls.length = 0;
    assert.equal(await send("/project-skill"), true);
    assert.deepEqual(calls.map((c) => c.method), ["commands.list", "session.send"]);
    assert.deepEqual(calls[0]!.params, { cwd: "/project", command: "project-skill" });
}

// A plain first message can't be refused once its session is made: Home's pages are in the session's browser before
// the turn starts, so the agent finds them there. A command's go once it's accepted (above).
app.activeId = undefined;
calls.length = 0;
carried.length = 0;
handOver.pages = async (...a) => void carried.push([...a, calls.map((c) => c.method)]);
assert.equal(await send("read the page I have open"), true);
assert.deepEqual(carried, [["created", "/project", undefined, []]]);
assert.deepEqual(calls.map((c) => c.method), ["session.send"]);
// A path is a message too, read as the server reads it (slashName).
carried.length = 0;
calls.length = 0;
app.activeId = undefined;
assert.equal(await send("/docs/setup.md matches the page I have open?"), true);
assert.deepEqual(carried.map((c) => c[3]), [[]]);
carried.length = 0;
app.activeId = undefined;
assert.equal(await send("/project-skill"), true);
assert.deepEqual(carried.map((c) => c[3]), [["session.send", "commands.list", "session.send"]]);

// A failed preflight retains Home without starting a session or hiding the error.
app.activeId = undefined;
commandFailure = new RpcError("Disconnected", "disconnected");
const beforeFailure = created;
assert.equal(await send("/oops"), false);
assert.equal(created, beforeFailure);
assert.equal(notices.at(-1)?.text, "Connection lost. It may not have been sent.");

// Local commands do not send files. They keep the attachment draft even when
// /new unmounts its composer, while removing the handled command text.
for (const command of ["/cost", "/new"]) {
    app.activeId = "command-session";
    composer = mount("command-session");
    composer.setText(command);
    composer.setAttachments(attachments);
    calls.length = 0;
    const before = created;
    assert.equal(await submit(), "command");
    assert.equal(created, before);
    assert.deepEqual(calls, []);
    composer.dispose();
    composer = mount("command-session");
    assert.equal(composer.text(), "");
    assert.deepEqual(composer.attachments(), attachments);
    // The next send can consist only of the files the command left behind.
    app.activeId = "command-session";
    failure = undefined;
    assert.equal(await submit(), true);
    assert.deepEqual(calls.at(-1), { method: "session.send", params: { id: "command-session", text: "", ...wire, literal: undefined } });
    assert.deepEqual(composer.attachments(), []);
    composer.dispose();
    composer = undefined;
}

// /mcp uses the shared command parser and opens the dialog without a model turn.
app.activeId = "original";
calls.length = 0;
assert.equal(await send("/mcp"), "command");
assert.equal(await send("/mcp server-name"), "command");
assert.deepEqual(mcpOpenings, [{ focus: undefined }, { focus: "server-name" }]);
assert.deepEqual(calls, []);

// On Home there's no session for these to work on: nothing is made, the text stays in the box, and the server's words say why.
for (const command of ["compact", "rewind", "fork", "mcp", "tasks", "rename", "export", "schedules"]) {
    app.activeId = undefined;
    composer = mount("home");
    composer.setText(`/${command} it`);
    commandFailure = new RpcError(`/${command} needs an open session`, "unknown_command");
    calls.length = 0;
    const before = created;
    assert.equal(await submit(), false);
    assert.equal(created, before);
    assert.deepEqual(calls, [{ method: "commands.list", params: { cwd: "/project", command } }]);
    assert.equal(notices.at(-1)?.text, `/${command} needs an open session`);
    assert.equal(composer.text(), `/${command} it`);
    composer.setText("");
    composer.dispose();
    composer = undefined;
}
commandFailure = undefined;
assert.equal(mcpOpenings.length, 2);

// /context must open the shared composer usage card without a server call.
app.activeId = "original";
calls.length = 0;
assert.equal(await send("/context"), "command");
assert.deepEqual(contextOpenings, [true]);
assert.deepEqual(calls, []);

// A server's file opens in the Files tab, at its line; one outside the session's folder can't, and it says so.
app.activeId = "on-server";
failure = undefined;
calls.length = 0;
editorHere = false;
await openInEditor("/srv/project/src/a.ts", 12);
await openInEditor("notes.md");
await openInEditor("/srv/project/~notes.md");
assert.deepEqual(calls, []);
assert.deepEqual(panelFiles, [
    [["/srv/project", "on-server"], { path: "src/a.ts", line: 12 }],
    [["/srv/project", "on-server"], { path: "notes.md", line: undefined }],
    [["/srv/project", "on-server"], { path: "~notes.md", line: undefined }],
]);
await openInEditor("/srv/project-two/a.ts");
await openInEditor("~/project/a.ts");
await openInEditor("../shared/a.ts");
assert.deepEqual(calls, []);
assert.deepEqual(notices.slice(-3).map((n) => n.text), Array(3).fill("Only this project's files open here"));
editorHere = true;
await openInEditor("/srv/project/src/a.ts");
assert.deepEqual(calls.map((c) => c.method), ["fs.open"]);
assert.equal(panelFiles.length, 3);
