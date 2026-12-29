// Check what each host actually offers, including the MCP registration that a
// coding CLI sees. A tool can appear and go away without replacing the agent.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tool } from "../src/tools/types";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const model = "sample:test";
mkdirSync(iso.home, { recursive: true });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "sample", name: "Example", baseUrl: "http://127.0.0.1:1", requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model }));

const { App } = await import("../src/ui/app");
const { Engine } = await import("../src/server/engine");
const { setupRun, endRun } = await import("../src/run-setup");
const { builtinsFor } = await import("../src/tools/index");
const { disposeSessionTools, stopToolEvents } = await import("../src/agent/session-tools");
const { onServer } = await import("../src/servers/role");
afterAll(iso.cleanup);

const folder = () => realpathSync(tempDir("tools-"));
const names = (list: Tool<any>[]) => list.map((t) => t.name);
const cron = ["CronCreate", "CronList", "CronDelete"];
const read = ["ListSessions", "ReadSession"];
const servers = ["ServerKey", "ServerAdd", "ServerRemove"];
const theme = onServer() ? [] : ["ThemeList", "ThemeSet"];

test("the terminal can read other sessions, and updates skills and MCP in place", async () => {
    const cwd = folder();
    const app = new App({ cwd, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
    try {
        const initial = names(app.tools());
        const shared = names(builtinsFor(app.settings, app.client));
        expect(initial).toEqual([...shared, ...cron, ...read, ...(app.toolState.servers ? servers : [])]);
        const sample = { name: "example", description: "Read notes", modelInvocable: true, userInvocable: true, source: "user" as const, file: "SKILL.md", dir: cwd };
        app.skills = [sample];
        const mock = app.tools()[0]!;
        app.mcp.tools = () => [{ ...mock, name: "mcp__example__read" }];
        app.toolState.servers = undefined;
        expect(names(app.tools())).toEqual([...shared, "Skill", ...cron, ...read, "mcp__example__read"]);
        app.skills = [{ ...sample, modelInvocable: false }];
        app.mcp.tools = () => [];
        expect(names(app.tools())).toEqual([...shared, ...cron, ...read]);
    } finally {
        stopToolEvents(app.toolState);
        await disposeSessionTools(app.toolState);
    }
});

test("one-off and SDK runs add no interactive tools or session controls", async () => {
    const s = await setupRun({ cwd: folder(), trusted: true, modelRef: model, persist: false, addDirs: [], allowedTools: [], disallowedTools: [], warn() {} });
    try {
        const list = names(s.tools());
        expect(list).toEqual(names(builtinsFor(s.settings, s.client, false)));
        expect(list).not.toContain("AskUserQuestion");
        expect(list).not.toContain("StartSession");
        expect(list).not.toContain("CronCreate");
    } finally { await endRun(s, undefined, undefined, () => {}); }
});

test("app sessions and their CLI registrations agree on session access and guest changes", async () => {
    const engine = new Engine({ listModels: async () => [] });
    try {
        const rt = await engine.createSession(folder(), { model });
        await rt.ready;
        const api = () => names(rt.agent!.tools);
        const served = (): string[] => (rt.agent as any).orchestrator().tools;
        const builtins = names(builtinsFor(rt.ws.settings, rt.client));
        const session = [...cron, ...read, "SendToSession", "StartSession"];
        const setup = rt.toolState.servers ? servers : [];
        expect(api()).toEqual([...builtins, ...session, "SuggestTask", ...setup, ...theme]);
        expect(served()).toContain("send_to_session");
        expect(served()).toContain("suggest_task");

        const peers = rt.toolState.peers!;
        rt.toolState.peers = { ...peers, send: undefined };
        expect(api()).toContain("ReadSession");
        expect(api()).not.toContain("StartSession");
        expect(served()).toContain("read_session");
        expect(served()).not.toContain("start_session");
        rt.toolState.peers = peers;

        rt.guestOf = "another";
        expect(api()).not.toContain("SuggestTask");
        expect(served()).not.toContain("suggest_task");
        rt.guestOf = undefined;
        expect(served()).toContain("suggest_task");
        rt.ws.settings.suggestTasks = false;
        expect(api()).not.toContain("SuggestTask");
        expect(served()).not.toContain("suggest_task");
        // A tool from an earlier turn still has a category, even when disabled.
        expect((rt as any).toolMeta({ name: "SuggestTask", input: {} }).category).toBe("meta");

        rt.toolState.notes = { scope: () => "tagged", list: () => [], read: async () => [], save: () => ({ saved: [], refused: [] }) };
        expect(api()).toEqual([...builtins, ...session, "ReadSuggestions", "NoteSuggestions", ...setup, ...theme]);
        expect(served()).toContain("read_suggestions");
        rt.toolState.notes = undefined;
        expect(api()).not.toContain("NoteSuggestions");
        expect(served()).not.toContain("read_suggestions");
    } finally { await engine.stop(); }
});
