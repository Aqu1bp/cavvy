// EffortSlider rendered with real Solid reactivity in an in-memory DOM (run by gui-effort.test.ts).
import { expect, mock, test } from "bun:test";
import { readFileSync } from "fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text, type Node } from "../helpers/gui-render";
import { effortAt, effortBeside, effortKey, effortLevels, effortOf, effortOn, effortStep, takesEffort } from "../../gui/src/lib/effort";

const key = (k: string) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false });
const source = () => readFileSync(new URL("../../gui/src/components/ModelPicker.tsx", import.meta.url), "utf8").replace(/^import .*;\r?\n/gm, "");

test("EffortSlider: the knob at the value, a dot per level, hover grows the one a click would pick, applies on click and drag", () => {
    const Slider = component(source(), "EffortSlider", { effortAt, effortKey, InfinityIcon: () => null, pickerSlot: {} });
    const levels = effortLevels({ effortLevels: ["low", "medium", "high", "xhigh"] });
    const [value, setValue] = solid.createSignal<string | undefined>("medium");
    const picked: string[] = [];
    const root = node("root");
    const dispose = renderer.render(() => Slider({ levels, get value() { return value(); }, onChange: (id: string) => { picked.push(id); setValue(id); } }), root);
    try {
        const slider = all(root).find((n) => n.props.role === "slider")!;
        Object.assign(slider, { getBoundingClientRect: () => ({ left: 0, width: 100 }), focus() {}, setPointerCapture() {} });
        // Where the knob is along the track, 0 to 1.
        const thumb = () => all(slider).find((n) => n.props.class === "effort-thumb")!;
        const place = () => parseFloat(thumb().props.style.left) / 100;
        const dots = () => all(slider).filter((n) => n.props.class === "effort-stop");
        const lit = () => dots().filter((d: Node) => d.props["data-on"]).length;
        const hovered = () => dots().findIndex((d: Node) => d.props["data-hov"]);
        const outer = () => all(root).find((n) => /^effort\b/.test(n.props.class ?? ""))!;
        const pointer = (type: string, x: number) => slider.props[type]({ clientX: x, button: 0, pointerId: 1, preventDefault() {} });

        expect(slider.props["aria-valuenow"]).toBe(2);
        expect(slider.props["aria-valuemax"]).toBe(4);
        expect(slider.props["aria-valuetext"]).toBe("Medium");
        // Medium is the second of four stops: a third of the way along.
        expect(place()).toBeCloseTo(1 / 3);
        expect(outer().props["data-unset"]).toBeUndefined();
        // A dot per level, named; those up to the knob lit.
        expect(dots().map((d: Node) => d.props.title)).toEqual(["Low", "Medium", "High", "Extra high"]);
        expect(lit()).toBe(2);

        // Hover grows the dot a click would pick, without picking; not the one the knob is on.
        pointer("onPointerMove", 95);
        expect(hovered()).toBe(3);
        pointer("onPointerMove", 30);
        expect(hovered()).toBe(-1);
        expect(picked).toEqual([]);
        pointer("onPointerMove", 95);
        pointer("onPointerLeave", 95);
        expect(hovered()).toBe(-1);

        // Click, then drag: it applies as it moves, once per stop; the knob is held while it does.
        pointer("onPointerDown", 60);
        expect(picked).toEqual(["high"]);
        expect(slider.props["data-drag"]).toBe(true);
        pointer("onPointerMove", 70);
        pointer("onPointerMove", 90);
        pointer("onPointerMove", 10);
        pointer("onPointerUp", 10);
        expect(picked).toEqual(["high", "xhigh", "low"]);
        expect(slider.props["data-drag"]).toBeUndefined();
        pointer("onPointerMove", 90);
        expect(picked).toEqual(["high", "xhigh", "low"]);
        expect(place()).toBe(0);

        // A value the model doesn't name (its default): an empty track, and it says so.
        setValue(undefined);
        expect(outer().props["data-unset"]).toBe(true);
        expect(place()).toBe(0);
        expect(lit()).toBe(0);
        expect([thumb().props.hidden, slider.props["aria-valuemin"], slider.props["aria-valuenow"]]).toEqual([true, 0, 0]);
        expect(slider.props["aria-valuetext"]).toBe("Default");

        // What the picker does with an arrow key's step (its onKey, tested below).
        setValue(levels[effortKey(key("ArrowRight"), -1, levels.length)!]!.id);
        expect(value()).toBe("low");
        expect(thumb().props.hidden).toBe(false);
        expect(slider.props["aria-valuemin"]).toBe(1);
        expect(slider.props["aria-valuenow"]).toBe(1);
        expect(slider.props["aria-valuetext"]).toBe("Low");

        setValue(undefined);
        pointer("onPointerDown", 60);
        pointer("onPointerUp", 60);
        expect(value()).toBe("high");
        expect(thumb().props.hidden).toBe(false);
        expect(place()).toBeCloseTo(2 / 3);
    } finally {
        dispose();
    }
});

test("EffortSlider: persistent is an ∞ past the levels; pressing it again goes back, dragging off it doesn't", () => {
    const Slider = component(source(), "EffortSlider", { effortAt, effortKey, InfinityIcon: () => null, pickerSlot: {} });
    const levels = effortLevels({ effortLevels: ["low", "medium", "high", "max", "persistent"] });
    const picked: string[] = [];
    const [value, setValue] = solid.createSignal<string>("medium");
    const root = node("root");
    const dispose = renderer.render(() => Slider({ levels, get value() { return value(); }, back: "medium", onChange: (id: string) => (picked.push(id), setValue(id)) }), root);
    try {
        const slider = all(root).find((n) => n.props.role === "slider")!;
        Object.assign(slider, { getBoundingClientRect: () => ({ left: 0, width: 100 }), focus() {}, setPointerCapture() {} });
        const of = (c: string) => all(root).filter((n) => n.props.class === c);
        const inf = () => all(root).find((n) => /^effort\b/.test(n.props.class ?? ""))!.props["data-inf"];
        const pointer = (type: string, x: number) => slider.props[type]({ clientX: x, button: 0, pointerId: 1, preventDefault() {} });
        expect([inf(), of("effort-inf").length, of("effort-stop").length, of("effort-label").length]).toEqual(["off", 1, 4, 4]);
        // Where max is, at the end of the levels, is still max.
        pointer("onPointerDown", 86);
        pointer("onPointerUp", 86);
        expect(picked).toEqual(["max"]);
        pointer("onPointerDown", 99);
        pointer("onPointerUp", 99);
        expect([inf(), of("effort-label").length]).toEqual(["on", 0]);
        expect([slider.props["aria-valuetext"], slider.props["aria-valuenow"], slider.props["aria-valuemax"]]).toEqual(["Persistent", 5, 5]);
        // Pressed again: back. Not until it's let go, so it can be dragged as a knob too.
        pointer("onPointerDown", 99);
        expect(picked).toEqual(["max", "persistent"]);
        pointer("onPointerUp", 99);
        expect(picked).toEqual(["max", "persistent", "medium"]);
        setValue("persistent");
        pointer("onPointerDown", 99);
        pointer("onPointerMove", 86);
        pointer("onPointerMove", 99);
        pointer("onPointerUp", 99);
        expect(picked.slice(3)).toEqual(["max", "persistent"]);
    } finally {
        dispose();
    }
});

test("EffortSlider: a secondary or middle press changes nothing and starts no drag", () => {
    const Slider = component(source(), "EffortSlider", { effortAt, effortKey, InfinityIcon: () => null, pickerSlot: {} });
    const levels = effortLevels({ effortLevels: ["low", "medium", "high", "xhigh"] });
    const picked: string[] = [];
    const root = node("root");
    const dispose = renderer.render(() => Slider({ levels, value: "medium", onChange: (id: string) => picked.push(id) }), root);
    try {
        const slider = all(root).find((n) => n.props.role === "slider")!;
        Object.assign(slider, { getBoundingClientRect: () => ({ left: 0, width: 100 }), focus() {}, setPointerCapture() {} });
        const pointer = (type: string, x: number, button = 0) => slider.props[type]({ clientX: x, button, pointerId: 1, preventDefault() {} });
        for (const button of [2, 1]) {
            pointer("onPointerDown", 90, button);
            pointer("onPointerMove", 10);
            pointer("onPointerUp", 10, button);
        }
        expect(picked).toEqual([]);
        // The primary button still picks.
        pointer("onPointerDown", 90);
        expect(picked).toEqual(["xhigh"]);
    } finally {
        dispose();
    }
});

test("the model picker's effort: a change the server refuses goes back to the level in force, and picking it again sends again (in a session and on Home)", async () => {
    // The real action; the store and the socket under it are stand-ins (the call fails once, as when disconnected).
    const calls: unknown[] = [];
    const errors: unknown[] = [];
    let fail = true;
    const stub = () => null;
    const app = { activeId: "s1" as string | undefined, settings: {}, models: [], providers: [], limits: {} };
    const [effort, setSessionEffort] = solid.createSignal<string | undefined>("medium");
    const rpc = { call: async (method: string, params: unknown) => {
        calls.push([method, params]);
        if (fail) throw new Error("Disconnected");
        return null;
    } };
    const names = (list: string[]) => Object.fromEntries(list.map((n) => [n, stub]));
    const state = () => ({
        // On Home the picker shows the saved default, which only a saved change moves.
        app, rpc, reportError: (e: unknown) => errors.push(e), toast: stub, awayMachine: () => undefined, overLink: () => false, editorReaches: () => true, openFileLabel: () => "Open in editor", homeAt: () => ({}), homeSettings: () => app.settings,
        noModel: () => false,
        setApp: (key: string, field: string, value: string) => { if (key === "settings" && field === "effort") setSessionEffort(value); },
        agentReady: async () => {},
        ...names(["activate", "awayUnopened", "connFor", "createSession", "homeCwdAfter", "homeHere", "homeModeOf", "homeShownMode", "homeDraftKey", "homeKey", "asksOwnWorktree", "clearHomeChoice", "startGone", "startPicked", "homeDirect", "setHomeDirect", "unmadeWorktree", "setHomeMaking", "homeOn", "homeOnMachine", "machineFor", "rpcFor", "setHomeAwayMode", "updateHomeSettings", "dropHandle", "rowOf", "forkMakingOf", "forkSession", "handleFor", "importCliSession", "markSeen", "refreshModels", "refreshProjects", "refreshProviders", "refreshSessions", "refreshSettings", "requestTrust", "revealBackground", "serversUi"]),
    });
    for (const file of ["app", "handles", "toasts", "machines", "sessions", "navigation", "home", "events", "notifications"]) mock.module(`../../gui/src/state/${file}`, state);
    // No servers here: the window is on this computer.
    mock.module("../../gui/src/lib/platform", () => ({ ...names(["copyText", "pickFolder"]), machine: undefined, isPhone: false, electron: undefined }));
    mock.module("../../gui/src/state/prefs", () => ({ prefs: {}, setPrefs: stub }));
    mock.module("../../gui/src/state/ui", () => ({
        ...names(["freeRail", "railOpen", "focusOutOfPanel", "requestComposerFocus", "setAgentFocus", "setArchiveRequest", "setContextCardOpen", "setFolderPickerOpen", "setMcpOpen", "setModePickerOpen", "setModelPickerOpen", "setRailOpen", "review", "setReview", "setRewindOpen", "setSettingsTab", "setPanelFull", "setInspectorPane", "setAskSideChat"]),
        shellLayout: () => ({ railMode: "dock" }),
        splitActions: {},
    }));
    const { setEffort } = await import("../../gui/src/state/actions");
    // The model picker holds the effort now: it opens on the slider, under the model's name, and the level in force
    // follows the name on the button ("Opus 5.5 xhigh").
    let keys: (e: any) => void;
    const kept: unknown[] = [];
    const Picker = component(source(), "ModelPicker", {
        pickerSlot: {},
        app, modelsFor: () => app.models, providersFor: () => app.providers, limitsFor: () => app.limits, refreshModelsFor: stub, connFor: () => "open", awayMachine: () => undefined, effortAt, effortBeside, effortKey, effortLevels, effortOf, effortOn, effortStep, takesEffort, setEffort, setFastMode: stub, setSettingsTab: stub,
        Menu: (p: { open: boolean; children: unknown; onKeyDown: (e: any) => void }) => (keys = p.onKeyDown, solid.createMemo(() => (p.open ? p.children : null))),
        menuIndex: () => 0, menuTypeahead: () => () => -1, comparePicks: () => undefined, setComparePicks: stub, planLimitKey: () => "", meterOf: () => undefined, nearLimit: () => undefined, limitBadge: () => "", planTitle: () => ({ title: "", plan: "" }), limitFor: () => undefined, limitName: () => "", covers: () => false, resolvedOn: () => undefined, servedFor: () => ({}),
        now: () => 0, sendsAccountPick: () => false, setAccount: stub, prefs: { favoriteModels: [], effortBefore: {} }, setPrefs: (...set: unknown[]) => kept.push(set), handleFor: () => undefined, noModel: () => false, refreshModels: stub, setModel: stub,
        setAddAccountFor: stub, toast: stub, isMod: () => false, mod: "Ctrl", withShortcut: (label: string) => label, requestAnimationFrame: () => 0,
        ...names(["InfinityIcon", "ProviderIcon", "Spinner", "ArrowLeft", "Check", "ChevronDown", "ChevronLeft", "ChevronRight", "CircleAlert", "Layers", "Plus", "RefreshCw", "Search", "Settings2", "Star", "Zap"]),
    });
    Object.assign(app, { providers: [], limits: {} });
    const current = { id: "m", ref: "mock:m", name: "M", provider: "mock", supportsReasoning: true, effortLevels: ["low", "medium", "high", "xhigh", "persistent"] };
    const root = node("root");
    const dispose = renderer.render(() => Picker({ current, get effort() { return effort(); }, open: true, setOpen() {} }), root);
    const settle = () => new Promise((r) => setTimeout(r, 0));
    try {
        const slider = () => {
            const s = all(root).find((n) => n.props.role === "slider")!;
            return Object.assign(s, { getBoundingClientRect: () => ({ left: 0, width: 100 }), focus() {}, setPointerCapture() {} });
        };
        const pick = (x: number) => {
            slider().props.onPointerDown({ clientX: x, button: 0, pointerId: 1, preventDefault() {} });
            slider().props.onPointerUp({});
        };
        // On the button, after the model's name; and beside the name in the popover, over the slider.
        const label = () => text(all(root).filter((n) => n.props.class === "bar-dim")[0]!).replace(/ effort$/, "");
        const inPopover = () => text(all(root).find((n) => n.props.class === "mp-current")!.children.find((n: Node) => n.props.class === "bar-dim")!);
        expect(label()).toBe("medium");
        expect(inPopover()).toBe("medium");

        pick(90);
        // Shown at once while it's on its way.
        expect(label()).toBe("xhigh");
        expect(inPopover()).toBe("xhigh");
        await settle();
        expect(calls).toEqual([["session.setEffort", { id: "s1", effort: "xhigh" }]]);
        // Refused: the session is still at medium, and the control says so.
        expect(errors).toHaveLength(1);
        expect(label()).toBe("medium");
        expect(slider().props["aria-valuetext"]).toBe("Medium");

        // Picking it again sends again; this time the server takes it.
        fail = false;
        pick(90);
        await settle();
        expect(calls).toHaveLength(2);
        expect(calls[1]).toEqual(["session.setEffort", { id: "s1", effort: "xhigh" }]);
        setSessionEffort("xhigh");
        expect(label()).toBe("xhigh");

        // Home: the same for the default the next session starts with.
        app.activeId = undefined;
        fail = true;
        pick(10);
        await settle();
        expect(calls[2]).toEqual(["settings.update", { patch: { effort: "low" } }]);
        expect(errors).toHaveLength(2);
        expect(label()).toBe("xhigh");
        fail = false;
        pick(10);
        await settle();
        expect(calls[3]).toEqual(["settings.update", { patch: { effort: "low" } }]);
        expect(label()).toBe("low");

        // The keys, which the panel takes for the slider: along the levels, and no others.
        const press = (k: string) => { let taken = false; keys({ ...key(k), target: slider(), preventDefault() { taken = true; } }); return taken; };
        for (const [k, level] of [["ArrowRight", "medium"], ["2", "medium"], ["Home", "low"], ["4", "xhigh"], ["End", "persistent"]] as const) {
            expect(press(k)).toBe(true);
            expect(label()).toBe(level);
        }
        // What persistent's ∞ goes back to is the level shown, though the server hasn't answered for it yet.
        expect(effort()).toBe("low");
        expect(kept).toEqual([["effortBefore", "new", "xhigh"]]);
    } finally {
        dispose();
    }
});
