// See gui-open-file.test.ts.
import { mock } from "bun:test";
import { strict as assert } from "node:assert";
import { RpcError } from "../../gui/src/lib/rpc";

const calls: { method: string; params: any }[] = [];
const notices: string[] = [];
const errors: unknown[] = [];
const panes: unknown[] = [];
let failure: unknown;
let editorHere = false;
const rpc = { call: async (method: string, params: any) => { calls.push({ method, params }); if (failure) throw failure; } };
const noop = () => {};
const state = () => ({
    app: { activeId: "on-server" }, rpc, rpcFor: () => rpc, awayMachine: () => "box", editorReaches: () => editorHere,
    handleFor: () => ({ view: { state: { cwd: "/srv/app" } } }), reportError: (e: unknown) => errors.push(e), toast: (text: string) => notices.push(text),
});
for (const file of ["app", "handles", "toasts"]) mock.module(`../../gui/src/state/${file}`, state);
mock.module("../../gui/src/state/actions", () => ({ openInEditor: noop }));
mock.module("../../gui/src/state/split", () => ({ split: () => undefined }));
mock.module("../../gui/src/state/prefs", () => ({ setPrefs: noop }));
mock.module("../../gui/src/state/ui", () => ({ setAgentFocus: noop, setInspectorPane: (p: unknown) => panes.push(p), setReview: noop, setSettingsTab: noop }));
const { filePanel, openFile, projectKey } = await import("../../gui/src/state/file-panel");
const shown = () => filePanel(projectKey("/srv/app", "on-server")).target();
const open = (path: string, line?: number, o = {}) => openFile(path, line, { sessionId: "on-server", ...o });

await open("/srv/app/src/a.ts", 12);
assert.deepEqual(shown(), { path: "src/a.ts", line: 12 });
assert.deepEqual(panes, ["files"]);
await open("lib/../README.md");
assert.deepEqual(shown(), { path: "README.md", line: undefined });
// One outside the project can't be shown there: said, and what's open stays.
await open("../shared/b.ts");
assert.deepEqual(notices, ["Only this project's files open here"]);
assert.deepEqual(shown(), { path: "README.md", line: undefined });
assert.deepEqual(calls, [] as typeof calls);

// On this computer: the editor, through the session or the folder it's in.
editorHere = true;
await open("src/a.ts", 3, { col: 2 });
assert.equal(calls.at(-1)?.method, "fs.open");
assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1)?.params)), { sessionId: "on-server", path: "src/a.ts", line: 3, col: 2 });
failure = new RpcError("Choose an editor", "no_editor");
await open("src/a.ts");
assert.equal(notices.at(-1), "No editor chosen");
failure = new RpcError("Boom", "x");
await open("src/a.ts");
assert.deepEqual(errors, [failure]);
