// A suggested task's card (gui/src/components/blocks/SuggestCard.tsx), compiled with Solid's client reactivity as
// gui-confirm-dialog.test.ts does: only the renderer and what it imports are stand-ins. What it starts with, that
// nothing in it takes focus or starts on Enter, and that changing what it starts with clears the last Start's news.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { transformSync } from "../gui/node_modules/@babel/core/lib/index.js";
import solidPreset from "../gui/node_modules/babel-preset-solid/index.js";
import * as solid from "../gui/node_modules/solid-js/dist/solid.js";
import { suggestionChoices, suggestionSource } from "../src/agent/suggest-start";
import { START_LIMITS, SUGGEST_LIMITS } from "../src/agent/suggest-limits";
import { basename } from "../gui/src/lib/format";
import { NO_PROJECT } from "../gui/src/lib/home-project";
import { LOADING_MODELS, startBlocked, startOffline } from "../gui/src/lib/suggestion-form";
import { turnAt } from "../src/transcript/position";

// The card and its per-window store must use the same Solid instance.
const startsSource = readFileSync(new URL("../gui/src/state/suggestion-starts.ts", import.meta.url), "utf8")
    .replace(/^import [^;]*;\n/gm, "")
    .replaceAll("export function ", "function ");
const source = startsSource + readFileSync(new URL("../gui/src/components/blocks/SuggestCard.tsx", import.meta.url), "utf8")
    .replace(/^import [^;]*;\n/gm, "")
    .replace("export default function SuggestCard", "function SuggestCard")
    .replace("export function Pending", "function Pending")
    .replace("export function SuggestJump", "function SuggestJump");

type Node = { tag: string; props: Record<string, any> };

/**
 * A keyed store on the same signals the compiled card uses (solid-js/store resolves to another build of Solid here,
 * whose changes the card's effects wouldn't see): what the card does with one, reading a key and setting a key.
 */
function createStore<T extends Record<string, any>>(init: T) {
    const sigs = new Map<string, [() => any, (v: any) => void]>();
    const at = (k: string) => {
        if (!sigs.has(k)) sigs.set(k, solid.createSignal(init[k]));
        return sigs.get(k)!;
    };
    return [new Proxy({}, { get: (_t, k) => at(String(k))[0]() }), (k: string, v: any) => at(k)[1](() => v)] as const;
}

function card(o: { claimedAt?: number; machine?: string; status?: (on?: string) => string; folder?: string; cwd?: string; from?: string; projectName?: string; inspect?: (path: string) => unknown; page?: { title: string; cwd: string; git: boolean; none?: boolean }; start?: (pick: any, calls: any) => Promise<any> } = {}) {
    const nodes: Node[] = [];
    const resolve = (value: any): any => (typeof value === "function" ? resolve(value()) : value);
    const renderer = {
        ...solid,
        effect: solid.createRenderEffect,
        memo: solid.createMemo,
        createElement: (tag: string) => {
            const node = { tag, props: {} };
            nodes.push(node);
            return node;
        },
        createTextNode: () => ({}),
        insertNode() {},
        setProp: (node: Node, key: string, value: any) => {
            node.props[key] = value;
        },
        // What's put in an element, as its text when it's text (a button's label).
        insert: (node: any, value: any) =>
            solid.createRenderEffect(() => {
                const v = resolve(value);
                if (typeof v === "string") node.text = v;
            }),
    };
    const compiled = transformSync(source, {
        filename: "SuggestCard.tsx",
        parserOpts: { plugins: ["typescript", "jsx"] },
        presets: [[solidPreset, { generate: "universal", moduleName: "test-renderer" }]],
        configFile: false,
        babelrc: false,
    })!.code!;
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(compiled).replace(/import \{ ([\w$]+) as ([\w$]+) \} from "test-renderer";/g, "const $2 = renderer.$1;");
    const picker: { props?: any } = {};
    const toggle: { props?: any } = {};
    const starts: any[] = [];
    const folderAsks: any[] = [];
    const models = [{ ref: "mock:a", provider: "mock", id: "a", name: "A" }, { ref: "mock:b", provider: "mock", id: "b", name: "B" }];
    const icon = () => ({});
    let now = 0;
    const timers = new Map<() => void, number>();
    const advance = (ms: number) => {
        now += ms;
        for (const [fn, at] of timers) if (at <= now && timers.delete(fn)) fn();
    };
    const deps = {
        SUGGEST_LIMITS,
        Date: { now: () => now },
        setTimeout: (fn: () => void, ms: number) => (timers.set(fn, now + ms), fn),
        clearTimeout: (fn: () => void) => timers.delete(fn),
        renderer,
        ...solid,
        createStore,
        app: { hello: { servers: 1, homeDir: "/home/me" } },
        connOn: o.status ?? (() => "open"),
        handleFor: () => ({ view: { state: { cwd: o.cwd ?? "/home/me/repo", from: o.from, projectName: o.projectName ?? "repo", title: "Fix the docs", mode: "default", branch: "main", model: { ref: "mock:a" } } } }),
        loadEarlier: async () => true,
        turnAt,
        // The pill looks for a card's element in the page: none is drawn here.
        document: { querySelector: () => null },
        CSS: { escape: (s: string) => s },
        loadMachine: async () => undefined,
        listsOn: () => ({}),
        machineOf: () => o.machine,
        modelsKnownOn: () => true,
        chooseFolder: async (ask: any) => {
            folderAsks.push(ask);
            return o.folder;
        },
        setFolderPickerOpen: (ask: any) => {
            folderAsks.push(ask);
            ask.then(o.machine && o.folder);
        },
        tildify: (path: string) => path.replace("/home/me", "~"),
        windowMachine: undefined,
        awayKey: (on: string | undefined) => (on === undefined ? undefined : on),
        boxName: (on: string | undefined) => on ?? "This Mac",
        suggestionSource, suggestionChoices, startBlocked, startOffline, LOADING_MODELS,
        defaultsOf: () => ({}),
        HERE: "This Mac",
        START_LIMITS,
        linkOn: async () => ({ call: async (_method: string, p: { path: string }) => (o.inspect ?? (() => ({})))(p.path) }),
        basename, NO_PROJECT,
        listServers: async () => [],
        modelsOf: () => models,
        openStarted: () => undefined,
        setSuggestion: async () => true,
        startedOn: () => undefined,
        startSuggestion: async (pick: any, calls: any) => {
            starts.push(pick);
            return o.start ? o.start(pick, calls) : { kind: "failed", message: "A isn't available on box. Pick another.", retry: false };
        },
        visible: (s: string) => s,
        whyLine: (s: any) => s.why,
        windowCalls: () => ({}),
        pickerSlot: {
            ModelPicker: (p: any) => {
                picker.props = p;
                return {};
            },
        },
        Menu: (p: any) => p.children,
        Spinner: () => ({}),
        Toggle: (p: any) => {
            toggle.props = p;
            return {};
        },
        Check: icon, ChevronDown: icon, CircleAlert: icon, Folder: icon, Laptop: icon, Server: icon, TriangleAlert: icon, X: icon,
    };
    const made = new Function(...Object.keys(deps), `${js}; return { SuggestCard, Pending, SuggestJump, problemOf };`)(...Object.values(deps));
    const suggestion = { id: "call-1", title: "Fix the flaky test", prompt: "It fails", why: "Saw it fail twice", at: 0, state: o.claimedAt === undefined ? "pending" : "starting", claimedAt: o.claimedAt };
    let dispose!: () => void;
    solid.createRoot((d: () => void) => {
        dispose = d;
        if (o.page) made.Pending({ suggestion, sessionId: "s1", key: "s1#call-1", enter: false, place: { from: o.page, dismiss: { label: "Dismiss", run() {} } } });
        else made.SuggestCard({ suggestion, sessionId: "s1" });
    });
    const find = (pred: (n: Node) => boolean) => nodes.find(pred);
    const byClass = (c: string) => find((n) => typeof n.props.class === "string" && n.props.class.split(" ").includes(c));
    return { nodes, picker, toggle, starts, advance, folderAsks, byClass, problem: () => made.problemOf["s1#call-1"], dispose, SuggestJump: made.SuggestJump, root: solid.createRoot };
}

test("it starts on the suggesting session's machine and folder, and nothing in it takes focus", () => {
    const c = card({ machine: "box", cwd: "/srv/repo" });
    try {
        // The model picker is the target machine's: the suggesting session's server.
        expect(c.picker.props.pickTarget.machine).toBe("box");
        expect(c.picker.props.currentRef).toBe("mock:a");
        expect(c.byClass("sg-folder")!.props["data-tip"]).toBe("/srv/repo");
        // Nothing focuses itself.
        expect(c.nodes.some((n) => "autofocus" in n.props || "autoFocus" in n.props)).toBe(false);
    } finally {
        c.dispose();
    }
});

test("on the Suggested page, with the session's worktree gone and the session open: it starts in the project it was made from", async () => {
    const c = card({ cwd: "/home/me/repo/.claude/worktrees/gone", page: { title: "Fix the docs", cwd: "/home/me/repo", git: true } });
    try {
        expect(c.byClass("sg-folder")!.props["data-tip"]).toBe("~/repo");
        c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!.props.onClick();
        await Bun.sleep(0);
        expect(c.starts[0]).toMatchObject({ cwd: "/home/me/repo", worktree: true });
    } finally {
        c.dispose();
    }
});

test("in a session without a project the task has none either: No project, no worktree, never that session's folder", async () => {
    for (const machine of [undefined, "box"]) {
        const root = machine ? "/home/dev/cavvy-chats" : "/home/me/cavvy-chats";
        const open = { machine, cwd: `${root}/sort-photos`, from: root, projectName: "No project" };
        // In the chat; and on the Suggested page, where its server says so with the session open or not.
        for (const o of [open, { ...open, page: { title: "Sort", cwd: root, git: false, none: true } }, { machine, page: { title: "Sort", cwd: root, git: false, none: true } }]) {
            const c = card(o);
            try {
                const folder = c.byClass("sg-folder")!;
                expect([folder.props["data-tip"], folder.props["aria-label"]]).toEqual(["No project", "Folder: No project"]);
                expect(c.nodes.some((n: any) => n.text === "No project")).toBe(true);
                expect(c.nodes.some((n: any) => /cavvy-chats|sort-photos/.test(n.text ?? ""))).toBe(false);
                expect([c.toggle.props, c.byClass("sg-check")]).toEqual([undefined, undefined]);
                c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!.props.onClick();
                await Bun.sleep(0);
                expect(c.starts[0]).toMatchObject({ on: machine, cwd: root, worktree: false });
            } finally {
                c.dispose();
            }
        }
    }
});

test("a folder picked is called what its own machine says it is", async () => {
    // The same path: where sessions without a project go on one machine, a real folder on another.
    for (const [machine, none] of [["box", true], ["box", undefined], [undefined, true], [undefined, undefined]] as const) {
        const asked: string[] = [];
        const c = card({ machine, folder: "/srv/cavvy-chats", inspect: (path) => (asked.push(path), { none }) });
        try {
            const folder = c.byClass("sg-folder")!;
            expect(c.nodes.some((n: any) => n.text === "repo")).toBe(true);
            folder.props.onClick();
            for (let i = 0; i < 50 && folder.props["data-tip"] === (machine ? "/home/me/repo" : "~/repo") || i < 5; i++) await Bun.sleep(1);
            expect(asked).toEqual(["/srv/cavvy-chats"]);
            expect(folder.props["data-tip"]).toBe(none ? "No project" : "/srv/cavvy-chats");
            expect(c.nodes.some((n: any) => n.text === (none ? "No project" : "cavvy-chats"))).toBe(true);
            c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!.props.onClick();
            await Bun.sleep(0);
            expect(c.starts[0]).toMatchObject({ cwd: "/srv/cavvy-chats", worktree: !none });
        } finally {
            c.dispose();
        }
    }
});

test("Enter in the title doesn't start it; the Start button does", async () => {
    const c = card();
    try {
        let prevented = false;
        c.byClass("sg-title")!.props.onKeyDown({ key: "Enter", preventDefault: () => (prevented = true), currentTarget: { blur() {} } });
        expect(prevented).toBe(true);
        expect(c.starts).toHaveLength(0);
        const start = c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!;
        expect(start.props.disabled).toBe(false);
        start.props.onClick();
        await Bun.sleep(0);
        expect(c.starts).toHaveLength(1);
    } finally {
        c.dispose();
    }
});

test("a prompt is sent as it's measured: without the blank space around it", async () => {
    const c = card();
    try {
        // As long as a prompt may be, with a few blank lines after: Start is on, and what's sent is what was counted.
        const value = `${"x".repeat(100_000)}\n\n\n\n\n`;
        c.byClass("sg-prompt")!.props.onInput({ currentTarget: { value } });
        const start = c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!;
        expect(start.props.disabled).toBe(false);
        start.props.onClick();
        await Bun.sleep(0);
        expect(c.starts[0].prompt).toHaveLength(100_000);
    } finally {
        c.dispose();
    }
});

test("picking another model, or turning New worktree off, clears the last Start's news", async () => {
    const c = card({ cwd: "/home/me/r1" });
    try {
        const start = () => c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!.props.onClick();
        start();
        await Bun.sleep(0);
        expect(c.problem()?.message).toBe("A isn't available on box. Pick another.");
        c.picker.props.pickTarget.model("mock:b");
        expect(c.problem()).toBeUndefined();
        start();
        await Bun.sleep(0);
        expect(c.problem()).toBeDefined();
        c.picker.props.pickTarget.effort("high");
        expect(c.problem()).toBeUndefined();
        start();
        await Bun.sleep(0);
        expect(c.problem()).toBeDefined();
        c.toggle.props.onChange(false);
        expect(c.problem()).toBeUndefined();
        // Editing the prompt or the title too (a hook that refused it: its reason goes once it's edited).
        start();
        await Bun.sleep(0);
        expect(c.problem()).toBeDefined();
        c.byClass("sg-prompt")!.props.onInput({ currentTarget: { value: "It fails, edited" } });
        expect(c.problem()).toBeUndefined();
        start();
        await Bun.sleep(0);
        expect(c.problem()).toBeDefined();
        c.byClass("sg-title")!.props.onInput({ currentTarget: { value: "Fix the flaky test, edited" } });
        expect(c.problem()).toBeUndefined();
    } finally {
        c.dispose();
    }
});

test("on a server, the folder picker opens at the card's folder there, or that machine's home when it has none", async () => {
    for (const [cwd, start] of [["/srv/app", "/srv/app"], ["", "~"]] as const) {
        const c = card({ machine: "box", cwd });
        try {
            c.byClass("sg-folder")!.props.onClick();
            for (let i = 0; i < 50 && !c.folderAsks.length; i++) await Bun.sleep(1);
            expect(c.folderAsks[0]?.start).toBe(start);
        } finally {
            c.dispose();
        }
    }
});

test("a server session's card moved to this computer opens the folder picker at home, not at the server's path", async () => {
    const c = card({ machine: "box", cwd: "/srv/app" });
    try {
        // The first item of "Runs on": this computer.
        c.byClass("menu-item")!.props.onClick();
        c.byClass("sg-folder")!.props.onClick();
        for (let i = 0; i < 50 && !c.folderAsks.length; i++) await Bun.sleep(1);
        expect(c.folderAsks[0]?.start).toBe("~");
        expect(c.folderAsks[0]?.link).toBeUndefined();
    } finally {
        c.dispose();
    }
});

test("Start on this computer still needs to claim the task on the original machine", async () => {
    const [connected, connect] = solid.createSignal(false);
    const c = card({ machine: "box", folder: "/local", status: (on) => on === "box" && !connected() ? "reconnecting" : "open" });
    try {
        c.byClass("menu-item")!.props.onClick();
        c.byClass("sg-folder")!.props.onClick();
        await Bun.sleep(0);
        expect(c.byClass("sg-folder")!.props["data-tip"]).toBe("/local");
        const start = c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!;
        expect(start.props.disabled).toBe(true);
        start.props.onClick();
        expect(c.starts).toHaveLength(0);
        connect(true);
        expect(start.props.disabled).toBe(false);
        start.props.onClick();
        expect(c.starts).toHaveLength(1);
        expect(c.starts[0]).toMatchObject({ cwd: "/local", from: { on: "box" } });
        expect(c.starts[0].on).toBeUndefined();
    } finally {
        c.dispose();
    }
});

test("the conversation's pill steps back through the waiting cards, round again from the oldest", () => {
    const c = card();
    const went: string[] = [];
    const waiting = (id: string, state = "pending") => ({ id, title: id, why: "", at: 0, state });
    const handle = {
        id: "s9",
        view: {
            // The first two in turns the window has (the second found by its step, the first by where it is); the third too.
            turns: [{ id: "t1", pos: { seg: 0, index: 0 }, blocks: [] }, { id: "t2", pos: { seg: 0, index: 4 }, blocks: [{ id: "b" }] }, { id: "t3", pos: { seg: 0, index: 8 }, blocks: [{ id: "c" }] }],
            state: { suggestions: [{ ...waiting("a"), pos: { seg: 0, index: 2 } }, waiting("b"), waiting("done", "started"), waiting("c"), waiting("gone")] },
        },
    };
    let dispose!: () => void;
    try {
        const before = c.nodes.length;
        c.root((d: () => void) => {
            dispose = d;
            c.SuggestJump({ handle, go: (turn: any) => went.push(turn.id), style: {} });
        });
        const pill = c.nodes.slice(before).find((n) => String(n.props.class).includes("jump-sg"))!;
        // The newest first, then back; the started one and the one with no place and no turn here are passed over.
        for (let i = 0; i < 4; i++) pill.props.onClick();
        expect(went).toEqual(["t3", "t2", "t1", "t3"]);
    } finally {
        dispose?.();
        c.dispose();
    }
});

test("after a Start that can be tried again, the button says Try again, and Start whenever it can't be pressed", async () => {
    const c = card({ start: async () => ({ kind: "failed", message: "box didn't answer.", retry: true }) });
    try {
        const button = () => c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!;
        button().props.onClick();
        for (let i = 0; i < 50 && (button() as any).text !== "Try again"; i++) await Bun.sleep(1);
        expect((button() as any).text).toBe("Try again");
        // Nothing to start with (no title): disabled, and not "Try again".
        c.byClass("sg-title")!.props.onInput({ currentTarget: { value: "" } });
        expect(button().props.disabled).toBe(true);
        expect((button() as any).text).toBe("Start");
        // A prompt longer than a start takes: said before Start, which is off, not after pressing it.
        c.byClass("sg-title")!.props.onInput({ currentTarget: { value: "Fix it" } });
        expect(button().props.disabled).toBe(false);
        c.byClass("sg-prompt")!.props.onInput({ currentTarget: { value: "x".repeat(100_001) } });
        expect(button().props.disabled).toBe(true);
        expect(c.byClass("sg-title")!.props.maxLength).toBe(80);
    } finally {
        c.dispose();
    }
});

test("reclaiming a stale task keeps Start disabled until the new attempt returns or times out", async () => {
    const first = Promise.withResolvers<any>();
    const c = card({ claimedAt: 5_000_000, start: () => first.promise });
    try {
        const start = c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!;
        expect(start.props.disabled).toBe(true);
        c.advance(59_999);
        expect(start.props.disabled).toBe(true);
        c.advance(101);
        expect(start.props.disabled).toBe(false);
        start.props.onClick();
        expect(start.props.disabled).toBe(true);
        start.props.onClick();
        expect(c.starts).toHaveLength(1);
        c.advance(60_100);
        expect(start.props.disabled).toBe(false);
        first.resolve({ kind: "failed", message: "Late answer" });
        await Bun.sleep(0);
        expect(c.problem()).toBeUndefined();
    } finally {
        first.resolve({ kind: "superseded" });
        c.dispose();
    }
});

test("once claimed, a late answer counts unless the user has started another attempt", async () => {
    for (const again of [false, true]) {
        const late = Promise.withResolvers<any>();
        let calls = 0;
        const c = card({ start: (_pick, controls) => {
            controls.claimed();
            return ++calls === 1 ? late.promise : Promise.resolve({ kind: "failed", message: "Second" });
        } });
        try {
            const start = c.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm btn-primary")!;
            start.props.onClick();
            c.advance(59_999);
            expect(start.props.disabled).toBe(true);
            c.advance(101);
            expect(start.props.disabled).toBe(false);
            if (again) start.props.onClick();
            late.resolve({ kind: "failed", message: "First" });
            await Bun.sleep(0);
            expect(c.problem()?.message).toBe(again ? "Second" : "First");
        } finally {
            late.resolve({ kind: "superseded" });
            c.dispose();
        }
    }
});
