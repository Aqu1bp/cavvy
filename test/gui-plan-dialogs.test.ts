// Render the actual Solid components with client reactivity, without a browser or sockets.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { modeOn, modesFor } from "../src/permissions/mode-list";
import { errorOf, removalChoice, sameRemoval } from "../gui/src/lib/worktree-form";
import { defaultFolder, worktreeParent } from "../src/util/worktree-path";
import { RpcError } from "../gui/src/lib/rpc";
import { transformSync } from "../gui/node_modules/@babel/core/lib/index.js";
import solidPreset from "../gui/node_modules/babel-preset-solid/index.js";
import * as solid from "../gui/node_modules/solid-js/dist/solid.js";

function component(source: string, name: string, dependencies: Record<string, any>) {
    const nodes: any[] = [];
    const resolve = (value: any): any => typeof value === "function" ? resolve(value()) : value;
    const renderer = {
        ...solid,
        effect: solid.createRenderEffect,
        memo: solid.createMemo,
        createElement: (tag: string) => { const node = { tag, props: {} }; nodes.push(node); return node; },
        createTextNode: (text: string) => ({ text }),
        insertNode() {},
        setProp: (node: any, key: string, value: any) => { node.props[key] = value; },
        insert: (node: any, value: any) => solid.createRenderEffect(() => { node.children = resolve(value); }),
    };
    const compiled = transformSync(source, {
        filename: `${name}.tsx`,
        parserOpts: { plugins: ["typescript", "jsx"] },
        presets: [[solidPreset, { generate: "universal", moduleName: "test-renderer" }]],
        configFile: false,
        babelrc: false,
    })!.code!;
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(compiled)
        .replace(/import \{ ([\w$]+) as ([\w$]+) \} from "test-renderer";/g, "const $2 = renderer.$1;");
    const scope = { renderer, ...solid, ...dependencies };
    return { nodes, render: new Function(...Object.keys(scope), `${js}; return ${name};`)(...Object.values(scope)) };
}

const planSource = readFileSync(new URL("../gui/src/components/PlanDialogs.tsx", import.meta.url), "utf8");
const archiveForm = readFileSync(new URL("../gui/src/state/archive.ts", import.meta.url), "utf8");
const archiveSource = readFileSync(new URL("../gui/src/components/ArchiveDialog.tsx", import.meta.url), "utf8");

const planForm = readFileSync(new URL("../gui/src/state/plan-form.ts", import.meta.url), "utf8");
function planComponent(source: string, name: string, deps: Record<string, any>) {
    return component(planForm.slice(planForm.indexOf("function createPlanForm(")) + "\n" + source, name, {
        app: { activeId: "source" }, machineOf: () => undefined, rpcFor: () => deps.rpc, errorOf, defaultFolder, worktreeParent, handleFor: () => undefined, modeOn, modesFor, IMPLEMENT_MODES: ["acceptEdits", "default", "auto"], ...deps,
    });
}

test("a worktree dialog request without Git safely shows the plan instead of dereferencing git", () => {
    let viewed = false;
    let implemented = false;
    const info = { plan: "# A plan", notGit: "This folder is not a Git repository." };
    const c = planComponent(planSource.slice(planSource.indexOf("function PlanDialog("), planSource.indexOf("function ViewPlan(")), "PlanDialog", {
        createResource: () => [() => info],
        ViewPlan: (p: any) => { viewed = p.info === info; },
        ImplementPlan: () => { implemented = true; throw new Error("No Git repository"); },
        SavePlan() {}, Dialog: (p: any) => p.children, Spinner() {}, AlertTriangle() {}, setPlanDialog() {},
    });
    solid.createRoot((dispose: () => void) => {
        c.render({ sessionId: "session", kind: "worktree" });
        expect(viewed).toBe(true);
        expect(implemented).toBe(false);
        dispose();
    });
});

function archiveDialog(removable: boolean, call: (method: string, params: any) => Promise<any>) {
    const results: any[] = [];
    let closes = 0;
    let dispose!: () => void;
    const request = { id: "session", title: "Planning", seq: 1, offer: { removable, reason: removable ? undefined : "Unpushed commits.", worktree: { path: "/repo/.claude/worktrees/plan", branch: "plan", main: "/repo" } } };
    const shared = archiveForm.slice(archiveForm.indexOf("function createArchiveForm("));
    const c = component(shared + "\n" + archiveSource.slice(archiveSource.indexOf("function ArchiveWorktree(")), "ArchiveWorktree", {
        app: {}, tildify: (path: string) => path,
        rpc: { call },
        setArchiveRequest: () => { closes++; },
        archivedWithWorktree: (id: string, result: any) => results.push({ id, ...result }),
        machine: undefined, machineOf: () => undefined, archiveRequest: () => request, errorOf, removalChoice, sameRemoval,
        // The buttons are the dialog's foot.
        Dialog: (p: any) => [p.children, p.footer],
        Spinner() {},
    });
    solid.createRoot((d: () => void) => {
        dispose = d;
        c.render({ request });
    });
    return { nodes: c.nodes, results, dispose, get closes() { return closes; } };
}

const settle = async () => { await Promise.resolve(); await Promise.resolve(); };

test("a rejected planInfo resource renders its inline error without throwing to an error boundary", async () => {
    const pending = Promise.withResolvers<any>();
    const errors: unknown[] = [];
    const c = planComponent(planSource.slice(planSource.indexOf("function PlanDialog("), planSource.indexOf("function ViewPlan(")), "PlanDialog", {
        rpc: { call: () => pending.promise },
        ViewPlan() {}, ImplementPlan() {}, SavePlan() {},
        Dialog: (p: any) => p.children, Spinner() {}, AlertTriangle() {}, setPlanDialog() {},
    });
    let dispose!: () => void;
    solid.createRoot((d: () => void) => {
        dispose = d;
        solid.createComponent(solid.ErrorBoundary, {
            fallback: (error: unknown) => { errors.push(error); return undefined; },
            get children() { return c.render({ sessionId: "session", kind: "worktree" }); },
        });
    });
    try {
        pending.reject(new Error("The plan could not be loaded"));
        await settle();
        expect(errors).toEqual([]);
        expect(c.nodes.some((n) => n.tag === "span" && n.children === "The plan could not be loaded")).toBe(true);
    } finally { dispose(); }
});

test("Trust and continue preserves the selected base when resuming the created worktree", async () => {
    const calls: any[] = [];
    const path = "/repo/.claude/worktrees/implementation";
    const rpc = { call: async (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "projects.trust") return null;
        return calls.length === 1
            ? { path, branch: "implementation", failed: { code: "needs_trust", folder: path, message: "Trust this folder" } }
            : { path, branch: "implementation", sessionId: "destination" };
    } };
    const info = { id: "plan", git: { main: "/repo", branch: "implementation", base: "main" }, mode: "default" };
    const navigated: string[] = [];
    const c = planComponent(planSource.slice(planSource.indexOf("function ImplementPlan(")) + `
        function mount() { return ImplementPlan({ sessionId: "source", info, form: createPlanForm("source", info.id), onClose() {} }); }
    `, "mount", {
        info, createResource: () => [() => info], rpc, sameMachine() {},
        IMPLEMENT_MODES: ["default"], MODE_CHOICES: { default: { label: "Ask for edits", hint: "Ask" } },
        home: (path: string) => path, errorOf: (error: Error) => ({ field: "general", message: error.message }),
        Dialog: (p: any) => p.children, Spinner() {}, toast() {}, activate(id: string) { navigated.push(id); },
    });
    let dispose!: () => void;
    solid.createRoot((d: () => void) => {
        dispose = d;
        c.render({});
    });
    try {
        const base = c.nodes.find((n) => n.tag === "input" && n.props.placeholder === "HEAD");
        base.props.onInput({ currentTarget: { value: "release-v2" } });
        const form = c.nodes.find((n) => n.tag === "form");
        form.props.onSubmit({ preventDefault() {} });
        await settle();
        expect(base.props.disabled).toBe(true);
        form.props.onSubmit({ preventDefault() {} });
        await settle();
        expect(calls).toEqual([
            { method: "session.implementPlan", params: { id: "source", toolId: "plan", branch: "implementation", base: "release-v2", mode: "default", resume: undefined } },
            { method: "projects.trust", params: { path, trust: true } },
            { method: "session.implementPlan", params: { id: "source", toolId: "plan", branch: "implementation", base: "release-v2", mode: "default", resume: path } },
        ]);
        expect(navigated).toEqual(["destination"]);
    } finally { dispose(); }
});

test("a plan belongs to the same session and machine through a trust retry and a late checkout", async () => {
    const app = { activeId: "source" };
    let machine = "box";
    const gate = Promise.withResolvers<void>();
    const checkOut = Promise.withResolvers<void>();
    const calls: string[] = [];
    const info = { id: "plan", cwd: "/repo", git: { main: "/repo", branch: "release", base: "main" }, mode: "default" };
    const rpc = { call: async (method: string) => {
        calls.push(method);
        if (method === "projects.trust") return gate.promise;
        if (calls.length === 1) throw new RpcError("Trust it", "needs_trust", "/project");
        await checkOut.promise;
        return { sessionId: "destination", path: "/repo/.claude/worktrees/release", branch: "release" };
    } };
    const c = planComponent("", "createPlanForm", {
        app, machineOf: () => machine, rpc, createResource: () => [() => info], sameMachine() {}, toast() {},
    });
    let dispose!: () => void;
    const form = solid.createRoot((d: () => void) => {
        dispose = d;
        return c.render("source");
    });
    try {
        await form.start();
        expect(form.trust()).toBe("/project");
        const trusting = form.start(form.trust());
        machine = "another";
        gate.resolve();
        expect(await trusting).toBeUndefined();
        expect(form.error().message).toContain("session changed");
        expect(calls).toEqual(["session.implementPlan", "projects.trust"]);
        machine = "box";
        const held = form.start();
        await form.start();
        app.activeId = "other";
        checkOut.resolve();
        expect(await held).toBeUndefined();
        expect(calls).toEqual(["session.implementPlan", "projects.trust", "session.implementPlan"]);
    } finally {
        dispose();
    }
});

test("Archive only is focused by default, and an ineligible worktree has no removal button", async () => {
    const calls: any[] = [];
    const d = archiveDialog(false, async (method, params) => { calls.push({ method, params }); return null; });
    try {
        expect(d.nodes.filter((n) => n.props.class === "btn btn-danger")).toHaveLength(0);
        const safe = d.nodes.find((n) => n.props.class === "btn btn-primary");
        expect(safe.props.autofocus).toBe(true);
        safe.props.onClick();
        await settle();
        expect(calls).toEqual([{ method: "session.archive", params: { id: "session", archived: true } }]);
        expect(d.results).toEqual([{ id: "session", archived: true, removed: false, kept: "Unpushed commits." }]);
    } finally { d.dispose(); }
});

test("Archive only prevents double submission and keeps the dialog on failure", async () => {
    const pending = Promise.withResolvers<any>();
    let calls = 0;
    const d = archiveDialog(true, () => { calls++; return pending.promise; });
    try {
        const safe = d.nodes.find((n) => n.props.class === "btn btn-primary");
        safe.props.onClick();
        safe.props.onClick();
        expect(calls).toBe(1);
        expect(safe.props.disabled).toBe(true);
        pending.reject(new Error("Disconnected"));
        await settle();
        expect(d.closes).toBe(0);
        expect(d.results).toHaveLength(0);
        expect(safe.props.disabled).toBe(false);
    } finally { d.dispose(); }
});

test("archive removal forwards an ignored-files token only after the second explicit click", async () => {
    const calls: any[] = [];
    const d = archiveDialog(true, async (_method, params) => {
        calls.push(params);
        return calls.length === 1
            ? { archived: false, ignored: ["cache"], total: 1, confirm: "shown-files" }
            : { archived: true, removed: true, closed: true };
    });
    try {
        d.nodes.find((n) => n.props.class === "btn btn-danger").props.onClick();
        await settle();
        expect(d.results).toHaveLength(0);
        expect(d.closes).toBe(0);
        expect(calls).toEqual([{ id: "session", archived: true, removeWorktree: true, deleteIgnored: undefined }]);
        d.nodes.filter((n) => n.props.class === "btn btn-danger").at(-1).props.onClick();
        await settle();
        expect(calls[1].deleteIgnored).toBe("shown-files");
        expect(d.results).toEqual([{ id: "session", archived: true, removed: true, closed: true }]);
    } finally { d.dispose(); }
});


test("a stale archive confirmation cannot stand in for trust and leaving while trust is pending stops removal", async () => {
    const calls: any[] = [];
    const trusted = Promise.withResolvers<void>();
    const d = archiveDialog(true, async (method, params) => {
        calls.push({ method, params });
        if (method === "projects.trust") return trusted.promise;
        throw new RpcError("Trust the project", "needs_trust", "/repo");
    });
    const last = () => d.nodes.filter((n) => n.props.class === "btn btn-danger").at(-1);
    try {
        const first = last();
        first.props.onClick();
        await settle();
        first.props.onClick();
        expect(calls).toHaveLength(1);
        last().props.onClick();
        expect(calls[1]).toEqual({ method: "projects.trust", params: { path: "/repo", trust: true } });
    } finally {
        d.dispose();
        trusted.resolve();
    }
    await settle();
    expect(calls).toHaveLength(2);
    expect(d.results).toHaveLength(0);
});

test("on OpenCode the new session's modes leave out Auto, and one inherited is shown as Accept edits but kept", async () => {
    const sent: any[] = [];
    const info = { id: "plan", git: { main: "/repo", branch: "implementation", base: "main" }, mode: "auto" };
    const c = planComponent("", "createPlanForm", {
        createResource: () => [() => info], sameMachine() {}, toast() {}, reportError() {},
        rpc: { async call(_method: string, params: any) { sent.push(params); return { path: "/repo/x", branch: "implementation", failed: { message: "no" } }; } },
        handleFor: () => ({ view: { state: { model: { provider: "opencode" } } } }),
    });
    await solid.createRoot(async (dispose: () => void) => {
        const form = c.render("source");
        expect([form.mode(), form.modes()]).toEqual(["acceptEdits", ["acceptEdits", "default"]]);
        await form.start();
        expect(sent[0].mode).toBe("auto");
        dispose();
    });
});
