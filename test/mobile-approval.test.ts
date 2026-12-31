import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import type { Interaction, PermissionInteraction, QuestionInteraction, PlanInteraction } from "../src/server/protocol";
import { outsideWords } from "../mobile/core/src/outside";
import { enabledModes, nextMode, permissionModes } from "../gui/src/lib/permission-modes";

test("the picker explains a disabled bypass, and neither Settings nor Shift-Tab selects it", () => {
    for (const bypass of [false, true]) {
        const menu = permissionModes(bypass);
        expect(menu.map((m) => m.id)).toEqual(["default", "acceptEdits", "plan", "auto", "bypassPermissions"]);
        expect(Boolean(menu.at(-1)!.off)).toBe(!bypass);
        expect(menu.at(-1)!.detail.includes("Settings")).toBe(!bypass);
        expect(permissionModes(bypass)).toBe(menu);
        // A model whose CLI has no Auto: without it, and the same list each time too.
        const without = permissionModes(bypass, "opencode");
        expect(without).toEqual(menu.filter((m) => m.id !== "auto"));
        expect(permissionModes(bypass, "opencode")).toBe(without);
        const cycle = enabledModes(bypass).map((m) => m.id);
        expect(cycle.includes("bypassPermissions")).toBe(bypass);
        expect(cycle.map((m) => nextMode(m, bypass))).toEqual([...cycle.slice(1), "default"]);
        expect(nextMode("bypassPermissions", bypass)).toBe("default");
    }
});

type Machine = Awaited<ReturnType<typeof startMachine>>;
type Check = (p: ReturnType<typeof startPhone>, machine: Machine, update: (interactions: Interaction[], bypassAllowed?: boolean, more?: object) => void) => Promise<void>;

async function onPhone(check: Check) {
    const machine = await startMachine();
    const p = startPhone(machine);
    try {
        const id = machine.session, session = () => p.views.get("session");
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => session()?.turns?.length && !session().busy);
        const socket = [...p.sockets].find(([, w]) => w.opens.includes(id))![0];
        let seq = 10_000;
        const update = (interactions: Interaction[], bypassAllowed = false, more: object = {}) => {
            const ops = [{ op: "state", patch: { interactions, bypassAllowed, ...more } }];
            p.tell("socket", socket, "message", JSON.stringify({ event: { type: "session.ops", sessionId: id, ops, seq: ++seq } }));
        };
        await check(p, machine, update);
    } finally {
        p.end();
        await machine.stop();
    }
}

test("on OpenCode the phone offers every mode but Auto, and offers it again after", () =>
    onPhone(async (p, _machine, update) => {
        const listed = () => p.views.get("session")?.mode.all.map((m: any) => m.name).join();
        const on = (provider: string) => ({ model: { ref: `${provider}:a`, id: "a", provider, providerName: provider } });
        update([], true, on("opencode"));
        await until(() => listed() === "Manual,Accept edits,Plan,Bypass");
        update([], true, on("claude-code"));
        await until(() => listed() === "Manual,Accept edits,Plan,Auto,Bypass");
    }), 40_000);

test("the phone updates the same request and shows each new permission and plan with its own choices", () =>
    onPhone(async (p, _machine, update) => {
        const session = () => p.views.get("session"), card = () => session()?.card;
        const prompt: PermissionInteraction = {
            kind: "permission", id: "a", title: "Show", heading: "Run a command", toolName: "Bash", command: "echo report",
            options: [{ id: "yes", label: "Allow once" }, { id: "session", label: "Allow for this session", short: "This session" }, { id: "no", label: "Deny" }],
        };
        update([prompt]);
        await until(() => card()?.code === "echo report");
        expect(card().command).toBeUndefined();
        expect(card().lines).toEqual([]);
        expect(outsideWords(prompt, card(), 38, 8).it).toBe("a");
        const risk = { ...prompt, description: "Agent wrote this", dangerous: true, reason: "Check the destination", hosts: ["reports.example.com"], secrets: ["REPORT_KEY"], plain: "Show the result" };
        update([risk, { ...prompt, id: "b" }], true);
        await until(() => card()?.danger);
        expect(card().code).toBeUndefined();
        expect(card()).toMatchObject({ before: "Run a command", command: prompt.command, waiting: "1 of 2 waiting", danger: risk.reason, plainLabel: "AI summary" });
        expect(card().lines).toEqual(["Sandboxed, with network access to reports.example.com", "It gets `$REPORT_KEY` in its environment."]);
        expect(card().choices[1]).toEqual({ id: "session", label: "This session", full: "Allow for this session" });
        expect(outsideWords(risk, card(), 38, 8).it).toBeUndefined();
        expect(session().mode.all.at(-1).off).toBeUndefined();
        update([prompt]);
        await until(() => card()?.code);
        expect(card().lines).toEqual([]);
        expect(card().danger).toBeUndefined();
        expect(card().waiting).toBeUndefined();
        expect(session().mode.all.at(-1).off).toBe(true);

        const options = prompt.options, path = "report.txt";
        const edit: PermissionInteraction = {
            id: "a", kind: "permission", toolName: "Edit", heading: "Edit a file", title: "Edit", category: "edit", path, options,
            diff: { path, status: "modified", added: 1, removed: 0, hunks: [
                { oldStart: 1, newStart: 1, oldLines: 0, newLines: 1, lines: [{ t: "add", b: 1, text: "Hello" }] },
            ] },
        };
        update([edit]);
        await until(() => card()?.diff);
        expect(card().diff).toMatchObject({ path, add: 1, del: 0 });
        expect(card().code).toBe(path);
        expect(card().body).toBeUndefined();
        expect(outsideWords(edit, card(), 38, 8).it).toBe("a");

        const read: PermissionInteraction = { kind: "permission", id: "a", options, toolName: "Read", heading: "Read a file", title: "Read", path };
        const web: PermissionInteraction = { kind: "permission", id: "a", options, toolName: "Fetch", heading: "Fetch a page", title: "Fetch", url: "https://example.com/", description: "Read this page" };
        const extension: PermissionInteraction = { kind: "permission", id: "a", options, toolName: "example", heading: "Use a tool", title: "Look up a report", json: "{}" };
        for (const [it, body, lines] of [[read, path, []], [web, web.url, [web.description]], [extension, extension.json, [extension.title]]] as const) {
            update([it]);
            await until(() => card()?.body === body);
            expect(card().diff).toBeUndefined();
            expect(card().command).toBeUndefined();
            expect(card().lines).toEqual([...lines]);
            expect(outsideWords(it, card(), 38, 8).it).toBeUndefined();
        }
        const plan: PlanInteraction = { kind: "plan", id: "review", toolId: "call", plan: "## First\n\nThen test" };
        update([plan]);
        await until(() => card()?.id === "review");
        expect(card()).toMatchObject({ tool: "call", plan: "First" });
        expect(JSON.stringify(card().md)).not.toContain("First");
        expect(JSON.stringify(card().md)).toContain("Then test");
        expect(card().choices.map((c: { mode: string }) => c.mode)).toEqual(["acceptEdits", "default", "auto"]);
        expect(card().choices.map((c: { label: string }) => c.label)).toEqual(["Approve, auto-accept edits", "Approve, ask for edits", "Approve in auto mode"]);
        update([{ ...plan, plan: "Introduction\n## More" }]);
        await until(() => !card().plan);
        expect(JSON.stringify(card().md)).toContain("More");
        update([]);
        await until(() => !card());
    }), 15_000);

test("a phone answer preserves an MCP text field exactly, including a delimiter made of spaces", () =>
    onPhone(async (p, machine) => {
        const { mcpInput } = await import("../src/mcp/elicitation");
        const id = machine.session, box = () => p.views.get("box");
        const rt = machine.engine.runtimes.get(id)!;
        const form = mcpInput("demo", rt.mcpAsker())!;
        p.tell("open", "box", "box", JSON.stringify({ id }));
        await until(() => box()?.draft);
        await p.run("typed", { id, text: "unsent" });
        const sessionMessages = rt.session.messages.length;
        let refuse = true;
        const handle = machine.engine.handle;
        machine.engine.handle = async (client, name, params) => {
            if (name === "session.respond" && refuse) {
                refuse = false;
                throw new Error("Try again");
            }
            return handle.call(machine.engine, client, name, params);
        };
        for (const text of ["  Jade  ", "   ", "default", undefined]) {
            const field = { type: "string", minLength: text?.length, maxLength: text?.length, default: "default" };
            const requestedSchema = { type: "object", properties: { delimiter: field }, required: ["delimiter"] };
            const result = form.elicit!({ mode: "form", message: "Delimiter?", requestedSchema }, new AbortController().signal);
            const ask = await until(() => box().answering?.id);
            expect(box().answering.formText).toBe(true);
            const target = { id, ask, draft: box().draft };
            const pick = () => p.run("pickAnswer", { id, it: ask, label: "default" });
            if (text === undefined) {
                await p.run("typed", { ...target, text: "not for the chat" });
                await p.run("respond", { id, it: ask, response: { kind: "question" } });
            } else if (text === "default") await pick();
            else {
                await p.run("typed", { ...target, text });
                if (refuse) {
                    expect((await p.run("submit", target)).how).toBe("kept");
                    await until(() => box().text === text && !box().sending);
                } else {
                    // A click with spaces in the box picks and unpicks instead of sending at once.
                    await pick();
                    await until(() => box().picked?.length === 1);
                    await pick();
                    await until(() => !box().picked?.length);
                }
                expect((await p.run("submit", target)).how).toBe("sent");
            }
            expect(await result).toEqual(text === undefined ? { action: "decline" } : { action: "accept", content: { delimiter: text } });
            await until(() => !box().answering);
            expect(box().text).toBe("unsent");
        }
        expect(rt.session.messages.length).toBe(sessionMessages);
    }), 15_000);

test("an answer that arrived elsewhere keeps a form value out of the phone chat, even when a refusal arrives late", () =>
    onPhone(async (p, machine, update) => {
        const id = machine.session, box = () => p.views.get("box");
        p.tell("open", "box", "box", JSON.stringify({ id }));
        await until(() => box()?.draft);
        await p.run("typed", { id, text: "message" });
        const q: QuestionInteraction = { kind: "question", id: "field", question: "Value?", multi: false, options: [], formText: true };
        let refuse: (() => void) | undefined;
        const handle = machine.engine.handle;
        machine.engine.handle = async (client, name, params) => {
            if (name !== "session.respond") return handle.call(machine.engine, client, name, params);
            await new Promise<void>((resolve) => { refuse = resolve; });
            throw new Error("Already answered");
        };
        update([q]);
        await until(() => box().answering?.id === q.id);
        const target = { id, ask: q.id, draft: box().draft };
        await p.run("typed", { ...target, text: "  form only  " });
        const pending = p.run("submit", target);
        await until(() => refuse);
        update([]);
        await until(() => !box().answering);
        refuse!();
        expect((await pending).how).toBe("kept");
        await p.run("typed", { ...target, text: "a late edit" });
        expect(box().text).toBe("message");
        expect(box().stashes ?? []).toEqual([]);

        // An ordinary answer still comes back when the card goes away.
        update([{ ...q, id: "ordinary", formText: undefined }]);
        await until(() => box().answering?.id === "ordinary");
        await p.run("typed", { id, text: "ordinary reply" });
        update([]);
        await until(() => !box().answering);
        expect(box().text).toContain("ordinary reply");
    }), 15_000);

test("the phone keeps a rejected answer, sends picks with text and files, and isolates other prompts", () =>
    onPhone(async (p, machine, update) => {
        const id = machine.session, box = () => p.views.get("box");
        p.tell("open", "box", "box", JSON.stringify({ id }));
        await until(() => box()?.draft);
        const replies: unknown[] = [];
        const handle = machine.engine.handle;
        machine.engine.handle = async (client, name, params) => {
            if (name !== "session.respond") return handle.call(machine.engine, client, name, params);
            replies.push(params);
            if (replies.length === 1) throw new Error("Try again");
            return null;
        };
        await p.run("typed", { id, text: "message" });
        const q: QuestionInteraction = { kind: "question", id: "q", question: "Which?", multi: true, options: [{ label: "A" }, { label: "B" }], attach: true };
        update([q]);
        await until(() => box().answering?.id === "q");
        expect(box().answering).toMatchObject({ send: "Answer", attach: true, placeholder: "Type your own answer…" });
        const target = { id, ask: "q", draft: box().draft };
        for (const label of ["B", "A"]) await p.run("pickAnswer", { id, it: "q", label });
        await p.run("typed", { ...target, text: "  C  " });
        await p.run("attach", { ...target, name: "note.txt", type: "text/plain", data: btoa("note") });
        expect((await p.run("submit", target)).how).toBe("kept");
        await until(() => box().picked?.length === 2 && box().attachments.length === 1);
        expect(box().text).toBe("  C  ");
        expect((await p.run("submit", target)).how).toBe("sent");
        const sent = { id, interactionId: "q", response: { kind: "question", answers: ["B", "A", "C"], files: [{ name: "note.txt", data: btoa("note") }] } };
        expect(replies).toEqual([sent, sent]);

        update([{ kind: "plan", id: "plan", plan: "First" }]);
        await until(() => box().answering?.id === "plan");
        expect(box().answering).toMatchObject({ send: "Send feedback", attach: false });
        const file = await p.run("attach", { id, name: "note.txt", type: "text/plain", data: btoa("note") });
        await until(() => box().blocked);
        expect(box().blocked).toBe("This answer can't take files");
        expect((await p.run("submit", { id, ask: "plan", text: "  change it  " })).how).toBe("kept");
        expect(replies).toHaveLength(2);
        await p.run("detach", { id, file: file.id });
        await until(() => !box().blocked);
        expect((await p.run("submit", { id, ask: "plan" })).how).toBe("sent");
        expect(replies[2]).toEqual({ id, interactionId: "plan", response: { kind: "plan", approved: false, feedback: "change it" } });

        for (const it of [
            { id: "secret", kind: "secret", name: "EXAMPLE_TOKEN", purpose: "test" },
            { id: "signin", kind: "signin", target: "example", name: "Example", step: "token" },
            { id: "confirm", kind: "confirm", title: "Continue", yes: "Yes", no: "No" },
        ] satisfies Interaction[]) {
            update([it]);
            await until(() => p.views.get("session")?.card?.id === it.id && !box().answering);
            expect(box().text).toBe("message");
            expect(box().attachments).toEqual([]);
        }
        expect(replies).toHaveLength(3);
    }), 15_000);
