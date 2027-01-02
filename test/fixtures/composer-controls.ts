// Exercise Composer's actual reactive markup and handlers with a small in-memory renderer.
import * as catalog from "../../gui/src/lib/model-catalog";
import { answerText, composerFileProblem, takesPdf } from "../../gui/src/lib/card-input";
import { createComparison, enoughModels, comparisonAttachmentProblem } from "../../gui/src/lib/comparison";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { transformSync } from "../../gui/node_modules/@babel/core/lib/index.js";
import solidPreset from "../../gui/node_modules/babel-preset-solid/index.js";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { useSessionDraft } from "../../gui/src/state/session-draft";
import { createComposerDraft } from "../../gui/src/lib/composer-draft";
import { composerStorage, createComposerStorage } from "../../gui/src/lib/drafts";
import { composingKey, revealMenuOption } from "../../gui/src/lib/composer-menu";
import { completionEdit, completionToken, createCompletions } from "../../gui/src/lib/completions";
import { argsHint, textPieces } from "../../gui/src/lib/commands";
import { createRunSheet, type RunRequest } from "../../gui/src/lib/run-sheet";
import { firstSendable, FOLLOW_UP_WORDS, followUpFor, followUpLabels, otherFollowUp } from "../../gui/src/lib/queue";
import { canStop } from "../../gui/src/lib/session-status";
import { takesComments, withComments } from "../../src/transcript/review-comments";
import { plural } from "../../gui/src/lib/format";
import { modeOn } from "../../gui/src/lib/permission-modes";
import { createReviewCommentStore } from "../../gui/src/state/review-comments";
import type { RunResult } from "../../src/server/protocol";
import { applyKeybindingsFile, keymap, matchKey, shortcut, shortcutHint, withShortcut } from "../../gui/src/state/keybindings";
import { eventStrokes } from "../../gui/src/lib/keystrokes";
import { os } from "../../gui/src/lib/platform";
import { expandedDown, expandedHeight, grow, GROW_MS } from "../../gui/src/lib/composer-size";
/** The keybindings follow the OS the tests run on (Mod is Ctrl off a Mac); the steer-or-queue key is Mod+Shift+Enter. */
const MOD = os === "macos" ? { metaKey: true } : { ctrlKey: true };

const saved = new Map<string, string>();
const localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } };
Object.assign(globalThis, { window: { localStorage } });
const persisted = () => createComposerStorage(() => localStorage);

const nodes: any[] = [];
const renderedText: string[] = [];
let focused: any;
let narrow = false;
let modal = false;
let frames: (() => void)[] = [];
const resolve = (v: any): any => typeof v === "function" ? resolve(v()) : v;
const renderer = {
    ...solid, effect: solid.createRenderEffect, memo: solid.createMemo, use: (fn: (el: any) => void, el: any) => fn(el),
    createElement(tag: string) {
        const node: any = { tag, props: {}, style: {}, children: [], selectionStart: 0, selectionEnd: 0, scrollHeight: 30, top: 0, topReads: 0, get scrollTop() { node.topReads++; return node.top; }, set scrollTop(v: number) { node.top = v; },
            focus() { focused = node; }, matches() { return tag === "textarea"; }, setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; },
            getBoundingClientRect: () => ({ top: 0, bottom: 100 }), closest: () => undefined, attributes: new Set<string>(), toggleAttribute(name: string, on: boolean) { if (on) node.attributes.add(name); else node.attributes.delete(name); },
        };
        nodes.push(node);
        return node;
    },
    createTextNode: () => ({}), insertNode() {},
    setProp: (n: any, k: string, v: any) => { n.props[k] = v; return v; },
    insert: (_n: any, v: any) => solid.createRenderEffect(() => { const value = resolve(v); if (typeof value === "string") renderedText.push(value); return value; }),
};
const sourceOf = (name: string) => readFileSync(new URL(`../../gui/src/components/${name}.tsx`, import.meta.url), "utf8").replace(/^import .*;\n/gm, "");
/** With its menu, which the app loads when one first opens. */
const queueActions = readFileSync(new URL("../../gui/src/state/queue.ts", import.meta.url), "utf8").replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
const source = queueActions + readFileSync(new URL("../../gui/src/state/completions.ts", import.meta.url), "utf8").replace(/^import .*;\n/gm, "").replace("export function", "function") + sourceOf("ComposerMenu").replace("export default function", "function").replace(/^export type/gm, "type") + sourceOf("Composer").replace(/^const (?:ComposerMenu|AttachmentChips|Dictation) = lazy.*\n/gm, "");
const compiled = transformSync(source, { filename: "Composer.tsx", parserOpts: { plugins: ["typescript", "jsx"] }, presets: [[solidPreset, { generate: "universal", moduleName: "test-renderer" }]], configFile: false, babelrc: false })!.code!;
const js = new Bun.Transpiler({ loader: "ts" }).transformSync(compiled).replace(/import \{ ([\w$]+) as ([\w$]+) \} from "test-renderer";/g, "const $2 = renderer.$1;").replace("export function Composer", "function Composer");
const [session, setSession] = solid.createSignal<string | undefined>("a");
const available = ["a", "b", "text"].map((id) => ({ provider: "mock", id, ref: `mock:${id}`, name: id, supportsImages: id !== "text" }));
const comparison = createComparison(() => "home", () => [{ provider: "mock", models: available }] as any, () => {});
const comparePicks = comparison.picks;
function setComparePicks(refs?: string[]) {
    comparison.enable(Boolean(refs), refs?.[0]);
    for (const ref of refs?.slice(1) ?? []) comparison.toggle(ref);
}
const runs: { request: RunRequest; response: ReturnType<typeof Promise.withResolvers<{ results: RunResult[] }>> }[] = [];
const runSheet = createRunSheet(() => ({
    start: (request) => { const response = Promise.withResolvers<{ results: RunResult[] }>(); runs.push({ request, response }); return response.promise; },
    trust: async () => {}, refresh: () => {},
}));
let waitingForSheet: Promise<void> | undefined;
const startRun = async (request: RunRequest, current: () => boolean) => {
    if (waitingForSheet) {
        await waitingForSheet;
        if (!current()) return false;
    }
    return runSheet.startRun(request);
};
const replies: ReturnType<typeof Promise.withResolvers<string[]>>[] = [];
/** The branch picked in Home's "Starts from". */
let startsFrom: string | undefined;
let sends = 0;
/** Files looked up over a session's own connection (rpcFor): the session asked for, and the one on screen then. */
const askedFor: [string | undefined, string | undefined][] = [];
let commandLists = 0;
let holdCommands = false;
let holdSend: Promise<void> | undefined;
const commentStore = createReviewCommentStore(() => undefined);
const noop = () => undefined;
const components = Object.fromEntries(["ArrowUp", "CornerDownRight", "QueueTab", "GoalTab", "FileText", "Folder", "Lightbulb", "Mic", "ListEnd", "Paperclip", "Pencil", "Plus", "Slash", "Sparkles", "SquareTerminal", "X", "ModelPicker", "EffortPicker", "ModePicker", "ComposerMeter", "Popover", "Ring", "ReviewCommentChips", "Maximize2", "Minimize2", "Square", "KeyRound", "Database", "ProviderIcon", "ScheduleTab", "StashTray"].map((key) => [key, noop]));
/** The box as the request card over it sees it (lib/card-answer.ts): the card stands in for the dock. */
const ComposerBoxContext = solid.createContext<any>();
let cardBox: any;
type SpeechSheet = { selection: { text: string; start: number; end: number }; insert: (result: { text: string; cursor: number }) => boolean; close: () => void };
let speechSheet: SpeechSheet | undefined;
let chips: { blocked?: string; readsPdf: boolean; onRemove: (i: number) => void };
const InteractionTab = () => void (cardBox = solid.useContext(ComposerBoxContext));
/** What the Steps strip was given: the session it's in and that session's view (StepsTray.tsx decides when it shows). */
const stepsTrays: { sessionId: string; view: any }[] = [];
const StepsTray = (p: { sessionId: string; view: any }) => void stepsTrays.push(p);
const [working, setWorking] = solid.createSignal(false);
const [goal, setGoal] = solid.createSignal<any>();
const [asks, setAsks] = solid.createSignal<any[]>([]);
const [activity, setActivity] = solid.createSignal<any>({ label: "Running bun test", since: Date.now() });
/** The last turn started an hour ago: an idle compaction counts from its own start, not from it. */
const turns = [{ startedAt: Date.now() - 3_600_000 }];
/** The session's model: one that can't be steered says so (ModelSummary.steers). */
const [model, setModel] = solid.createSignal<any>({});
const sessionState = { cwd: "/workspace", queued: ["joins", "waits"], queueIds: [1, 2], queuedModes: ["steer", "queue"], get interactions() { return asks(); }, get model() { return model(); }, get activity() { return activity(); }, get busy() { return working(); }, get goal() { return goal(); } };
let interrupts = 0;
/** What the server hands back to the box (a "draft" event). */
const [opened, setOpened] = solid.createSignal(false);
const [handedBack, setHandedBack] = solid.createSignal<any>();
const sent: { text: string; followUp?: string }[] = [];
/** What went with each message sent. */
const sentAttachments: unknown[][] = [];
const calls: { method: string; params: any }[] = [];
const [homeCwd, setHomeCwd] = solid.createSignal("/workspace");
const appState = { conn: "open", get homeCwd() { return homeCwd(); }, settings: {} as { followUpBehavior?: string }, models: [{ provider: "mock", models: available }] };
/** The composer opening or closing its large size told the conversation to glide with it. */
let dockGlides = 0;
const [parked, setParked] = solid.createSignal(false);
const [composerAdd, setComposerAdd] = solid.createSignal<any>();
const deps = { ...solid, ...components, tagsFor: () => undefined, ComposerBoxContext, InteractionTab, StepsTray, stepsTrayShown: () => false, expandedDown, expandedHeight, grow, GROW_MS, motionMs: () => 0, glideDock: () => void dockGlides++, shellLayout: () => ({ column: { h: 800 } }), renderer, createComposerDraft, composerStorage, composingKey, revealMenuOption, completionEdit, completionToken, createCompletions, textPieces, argsHint, firstSendable, FOLLOW_UP_WORDS, followUpFor, followUpLabels, otherFollowUp, canStop, now: () => Date.now(), turnDuration: (ms: number) => `${Math.round(ms / 1000)}s`, keymap, matchKey, withShortcut, shortcut, shortcutHint, eventStrokes,
    ...catalog, comparison, enoughModels, comparisonAttachmentProblem, startRun,
    takesComments, withComments, plural, setReview: noop,
    useSessionDraft, reviewComments: commentStore,
    createLifetimeGuard: () => (fn: any) => fn, wasDeleted: () => false, showSending: () => () => undefined,
    fitComposerBar: () => noop,
    app: appState,
    handleFor: (id?: string) => id ? ({ id, view: { state: sessionState, turns }, draft: handedBack, setDraft: setHandedBack, ready: opened }) : undefined,
    contextCardOpen: () => false, setContextCardOpen: noop, contextView: () => ({ ring: false }),
    usePane: () => ({ focused: () => !parked(), parked, split: () => false, rightmost: () => true, share: () => 1, wasFocused: () => true }), focusComposer: () => 0, composerAdd, setComposerAdd, modelPickerOpen: () => false, modePickerOpen: () => false, settingsTab: () => undefined, columnHeight: () => "800px",
    setModelPickerOpen: noop, setModePickerOpen: noop, answerText, composerFileProblem, takesPdf,
    electron: { speech: {} },
    Dictation: (p: SpeechSheet) => {
        speechSheet = p;
        solid.onCleanup(() => { speechSheet = undefined; });
    },
    AttachmentChips: (p: typeof chips) => void (chips = p),
    readAttachment: async (f: { name: string }) => f.name.endsWith(".pdf")
        ? { kind: "pdf", name: f.name, size: 3, data: "cGRm" }
        : { kind: "image", name: f.name, size: 3, mediaType: "image/png", data: "cG5n" },
    prefs: { enterSends: true }, mod: "⌘", isMod: (e: any) => e.metaKey, interrupt: () => void interrupts++, far: {},
    send: async (text: string, attachments: unknown[], opts: { accepted: (id: string) => void; followUp?: string }) => { sends++; sent.push({ text, followUp: opts.followUp }); sentAttachments.push(attachments); if (holdSend) await holdSend; opts.accepted(session()); return true; }, toast: noop, reportError: noop,
    // A session of another machine asks over its own connection (state/app.ts rpcFor): here, all are this one, and
    // which asked through it is noted.
    get rpcFor() { return (sessionId?: string) => ({ call: (method: string, params: unknown) => (askedFor.push([sessionId, session()]), this.rpc.call(method, params)) }); },
    modeOn, connFor: () => appState.conn, awayMachine: () => undefined, overLink: () => false, editorReaches: () => true, openFileLabel: () => "Open in editor", modelsFor: () => appState.models ?? [], providersFor: () => appState.providers ?? [], limitsFor: () => appState.limits ?? {}, homeSettings: () => appState.settings ?? {}, homeModeOf: () => appState.homeMode, homeShownMode: () => appState.homeMode, homeDraftKey: () => "home", serversUi: async () => ({}),
    // Home's "Starts from".
    homeStartsFrom: () => startsFrom, startPicked: () => startsFrom,
    clearHomeChoice: (_cwd: string, _on: string | undefined, sent: { start?: string }) => { if (startsFrom === sent.start) startsFrom = undefined; },
    rpc: { call: async (method: string, params: any) => { calls.push({ method, params }); if (method === "session.draft") return; if (method === "suggestions.find") return []; if (method === "commands.list") { commandLists++; if (holdCommands) return new Promise(() => {}); return [{ name: "help", description: "Help" }, { name: "pdf", description: "Read PDFs", skill: true }, { name: "compact", description: "Summarize", noAttachments: true }]; } const reply = Promise.withResolvers<string[]>(); replies.push(reply); return reply.promise; } },
    window: { innerHeight: 800, matchMedia: () => ({ matches: narrow }) },
    document: { get activeElement() { return focused; }, querySelector: () => modal ? {} : undefined, documentElement: { getBoundingClientRect: () => ({ top: 0, bottom: 800 }) } },
    requestAnimationFrame: (fn: () => void) => { frames.push(fn); return frames.length; }, cancelAnimationFrame: noop,
};
const Composer = new Function(...Object.keys(deps), `${js}; return Composer;`)(...Object.values(deps));
let dispose!: () => void;
solid.createRoot((d) => { dispose = d; Composer({ get sessionId() { return session(); }, compare: { available: true } }); });
const ta = nodes.find((n) => n.tag === "textarea");
const tick = () => { const queue = frames; frames = []; queue.forEach((f) => f()); };
const input = (text: string) => { ta.selectionStart = text.length; ta.selectionEnd = text.length; ta.props.onInput({ currentTarget: { value: text } }); };
const key = (key: string, extra = {}) => { const event = { key, isComposing: false, keyCode: 0, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {}, ...extra }; ta.props.onKeyDown(event); return event; };
tick();
assert.equal(focused, ta);
// Opening Dictate captures the selection. Parking this pane must close it and invalidate late results.
{
    const dictate = nodes.find((n) => n.props["aria-label"] === "Dictate");
    input("a word");
    ta.selectionStart = 2;
    dictate.props.onClick();
    const first = speechSheet!;
    assert.equal(first.selection.text, "a word");
    assert.deepEqual([first.selection.start, first.selection.end], [2, 6]);
    setParked(true);
    assert.equal(speechSheet, undefined);
    setParked(false);
    tick();
    dictate.props.onClick();
    assert.equal(first.insert({ text: "stale", cursor: 5 }), false);
    assert.equal(speechSheet!.insert({ text: "a sentence", cursor: 10 }), true);
    assert.equal(ta.selectionStart, 10);
    assert.equal(speechSheet, undefined);
    dictate.props.onClick();
    assert.equal(speechSheet!.selection.text, "a sentence");
    speechSheet!.close();
    assert.equal(speechSheet, undefined);
    assert.equal(sends, 0);
    input("");
    tick();
}
// A mouse press can start the focus fade before the click parks the pane. The transition event can also
// arrive after parking. Only the box's own shadow should be cancelled in either order.
{
    const box = nodes.find((n) => n.props.class === "composer-box card-surface");
    const cancelled: string[] = [];
    const fade = (name: string, target = box, propertyName = "box-shadow") => box.props.onTransitionRun({
        type: "transitionrun", target, propertyName, animation: { playState: "finished", cancel: () => cancelled.push(name) },
    });
    fade("before");
    fade("child", ta);
    fade("other", box, "opacity");
    assert.deepEqual(cancelled, []);
    setParked(true);
    assert.deepEqual(cancelled, ["before"]);
    fade("after");
    assert.deepEqual(cancelled, ["before", "after"]);
    focused = undefined;
    setParked(false);
    tick();
    assert.equal(focused, ta);
    fade("visible");
    box.props.onTransitionEnd({ type: "transitionend", target: box, propertyName: "box-shadow" });
    setParked(true);
    assert.deepEqual(cancelled, ["before", "after"]);
    setParked(false);
    tick();
}
// Its top is faded only while it's scrolled (composer.css: [data-scrolled]); where it's scrolled to isn't read as it
// mounts, when that would lay the page out.
assert.equal(ta.topReads, 0);
assert.equal(ta.attributes.has("data-scrolled"), false);
ta.scrollTop = 12;
ta.props.onScroll();
assert.equal(ta.attributes.has("data-scrolled"), true);
ta.scrollTop = 0;
ta.props.onScroll();
assert.equal(ta.attributes.has("data-scrolled"), false);
// The Steps strip goes in the composer's stack, with this session's view.
assert.equal(stepsTrays.length, 1);
assert.equal(stepsTrays[0]!.sessionId, "a");
assert.equal(stepsTrays[0]!.view.state, sessionState);
await Bun.sleep(0);
input("/h");
assert.equal(ta.props.role, "combobox");
assert.equal(ta.props["aria-expanded"], true);
assert.ok(ta.props["aria-activedescendant"]);
assert.ok(nodes.some((n) => n.props.role === "option" && n.props["aria-selected"]));
for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    assert.equal(key("Enter", ime).prevented, false);
    assert.equal(ta.props.value, "/h");
    assert.equal(sends, 0);
}
key("Escape");
assert.equal(ta.props["aria-expanded"], false);
assert.equal(ta.props["aria-activedescendant"], undefined);
// $ opens the skills at the cursor (asking the server again for new ones); the pick goes where the $ was.
const listsBefore = commandLists;
input("fill it in with $");
assert.equal(commandLists, listsBefore + 1);
await Bun.sleep(0);
input("fill it in with $p");
assert.equal(ta.props["aria-expanded"], true);
assert.ok(renderedText.includes("Read PDFs"));
key("Enter");
assert.equal(ta.props.value, "fill it in with $pdf ");
assert.equal(sends, 0);
// Prices and shell variables don't open it.
input("costs $5");
assert.equal(ta.props["aria-expanded"], false);
input("echo $HOME");
assert.equal(ta.props["aria-expanded"], false);
let shownFrom = renderedText.length;
input("@missing");
// A quick answer opens the menu with its rows, no "Searching…" first; a slow one says it's looking.
assert.ok(!renderedText.slice(shownFrom).includes("Searching…"), "no flash of Searching… for an answer that comes quickly");
await Bun.sleep(220);
assert.ok(renderedText.slice(shownFrom).includes("Searching…"), "a slow search says so");
assert.equal(ta.props["aria-expanded"], true);
assert.ok(nodes.some((n) => n.props.role === "listbox" && n.props["aria-busy"] === true));
replies.at(-1)!.resolve([]);
await Bun.sleep(0);
assert.equal(ta.props["aria-expanded"], true); // Empty state remains visible.
assert.ok(renderedText.includes("No matching files"));
assert.equal(ta.props["aria-activedescendant"], undefined);
input("@fil");
await Bun.sleep(80);
replies.at(-1)!.resolve(["one", "two", "three"]);
await Bun.sleep(0);
// Typing on: the rows stay while the next search runs, so the menu doesn't blink empty at each key.
shownFrom = renderedText.length;
input("@files");
assert.notEqual(ta.props["aria-activedescendant"], undefined, "the rows stay while it searches again");
await Bun.sleep(220);
assert.notEqual(ta.props["aria-activedescendant"], undefined, "even while the search is slow");
assert.ok(!renderedText.slice(shownFrom).includes("Searching…"), "and it doesn't say Searching… over them");
replies.at(-1)!.resolve(["one", "two", "three"]);
await Bun.sleep(0);
const first = ta.props["aria-activedescendant"];
key("ArrowDown");
assert.notEqual(ta.props["aria-activedescendant"], first);
key("Enter");
assert.equal(ta.props.value, "@two ");
assert.equal(sends, 0);
tick();
input("@stale");
await Bun.sleep(80);
const stale = replies.at(-1)!;
setSession("b");
tick();
assert.equal(ta.props.value, "");
stale.resolve(["old-session-file"]);
await Bun.sleep(0);
assert.equal(ta.props["aria-expanded"], false);
assert.equal(ta.props["aria-activedescendant"], undefined);
composerStorage.remember("a", "only A");
composerStorage.remember("b", "older B");
composerStorage.remember("b", "newer B");
key("ArrowUp");
assert.equal(ta.props.value, "newer B");
ta.selectionStart = 0;
key("ArrowUp");
assert.equal(ta.props.value, "older B");
ta.selectionStart = ta.props.value.length;
key("ArrowDown");
assert.equal(ta.props.value, "newer B");
ta.selectionStart = ta.props.value.length;
key("ArrowDown");
assert.equal(ta.props.value, "");
const field = { matches: () => true };
focused = field;
setSession("c"); tick();
assert.equal(focused, field);
narrow = true; focused = undefined;
setSession("d"); tick();
assert.equal(focused, undefined);
narrow = false; modal = true;
setSession("e"); tick();
assert.equal(focused, undefined);
modal = false;
setSession("f"); tick();
assert.equal(focused, ta);
input("sent from F");
key("Enter");
await Bun.sleep(0);
assert.deepEqual(composerStorage.history("f"), ["sent from F"]);
assert.equal(composerStorage.draft("f"), "");
assert.equal(ta.props.value, "");
{
    // A long draft stops at its modest height and scrolls (composer.css): the expand button shows. It, or Mod+Shift+E,
    // opens it large (here, as far down the page as there's room) and closes it again; sending closes it.
    const root = nodes.find((n) => typeof n.props.class === "string" && n.props.class.startsWith("composer-root "));
    const cls = () => String(root.props.class).split(/\s+/);
    const expandButtons = () => nodes.filter((n) => n.props.class === "icon-btn icon-btn-sm composer-expand").length;
    Object.assign(ta, { scrollHeight: 400, clientHeight: 154, offsetHeight: 154 });
    input("a long draft");
    tick();
    assert.ok(cls().includes("expandable"), "past the modest height the expand button shows");
    assert.ok(!cls().includes("expanded"));
    assert.equal(expandButtons(), 1);
    assert.match(nodes.findLast((n) => n.props.class === "icon-btn icon-btn-sm composer-expand").props.title, /^Expand \(/, "its tooltip names its key");
    const glidesBefore = dockGlides;
    assert.equal(key("E", { ...MOD, shiftKey: true, code: "KeyE" }).prevented, true);
    assert.ok(cls().includes("expanded"));
    assert.equal(ta.style.height, "830px", "from 154px down to 24px above the page's foot (800px), less what's under the text");
    assert.equal(dockGlides, glidesBefore + 1, "the conversation glides with the dock");
    assert.equal(focused, ta);
    nodes.findLast((n) => n.props.class === "icon-btn icon-btn-sm composer-expand").props.onClick();
    assert.ok(!cls().includes("expanded"), "the button closes it");
    assert.ok(cls().includes("expandable"));
    key("E", { ...MOD, shiftKey: true, code: "KeyE" });
    assert.ok(cls().includes("expanded"));
    key("Enter");
    await Bun.sleep(0);
    assert.equal(sent.at(-1)!.text, "a long draft");
    assert.ok(!cls().includes("expanded"), "sending closes it");
    // ↑ in the empty box still brings the last message back.
    Object.assign(ta, { scrollHeight: 30, clientHeight: 44 });
    tick();
    assert.ok(!cls().includes("expandable"), "a short draft fits: no button");
    key("ArrowUp");
    assert.equal(ta.props.value, "a long draft");
    input("");
    tick();
    // A send that completes late doesn't close a newer draft opened large meanwhile.
    const gate = Promise.withResolvers<void>();
    holdSend = gate.promise;
    Object.assign(ta, { scrollHeight: 400, clientHeight: 154 });
    input("sent slowly");
    key("Enter");
    await Bun.sleep(0);
    input("the next long draft");
    tick();
    key("E", { ...MOD, shiftKey: true, code: "KeyE" });
    assert.ok(cls().includes("expanded"));
    // The keys let go (mod+shift held flips the send button's way).
    ta.props.onKeyUp({ key: "Shift", isComposing: false, keyCode: 0 });
    gate.resolve();
    holdSend = undefined;
    await Bun.sleep(0);
    tick();
    assert.equal(ta.props.value, "the next long draft", "the newer draft stays");
    assert.ok(cls().includes("expanded"), "and stays open large");
    nodes.findLast((n) => n.props.class === "icon-btn icon-btn-sm composer-expand").props.onClick();
    Object.assign(ta, { scrollHeight: 30, clientHeight: 44 });
    input("");
    tick();
    assert.ok(!cls().includes("expanded"));
}
// While a turn runs: Enter does what the setting says (steer by default), mod+shift+enter the other; idle, neither is sent.
assert.equal(sent.at(-1)!.followUp, undefined);
// Idle, mod+shift+enter sends as Enter does (the turn it was meant for may have just ended); with nothing written, nothing.
input("the turn just ended");
assert.equal(key("Enter", { ...MOD, shiftKey: true }).prevented, true);
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "the turn just ended", followUp: undefined });
{
    const before = sends;
    input("");
    assert.equal(key("Enter", { ...MOD, shiftKey: true }).prevented, false);
    assert.equal(sends, before);
}
setWorking(true);
// The box says in a few words what sending does now (the keys are the send button's hint).
assert.equal(ta.props.placeholder, "Steer this turn…");
// Writing while it runs: nothing beside the send button; pointed at, it says both ways and their keys.
const hintFrom = renderedText.length;
input("steer this");
assert.equal(nodes.filter((n) => String(n.props.class).startsWith("c-alt")).length, 0, "no key chip in the box");
const hint = renderedText.slice(hintFrom);
assert.ok(hint.includes("Steer: joins this turn at its next step") && hint.includes("Queue: runs after this turn"), "the send button's hint names this way and the other");
key("Enter");
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "steer this", followUp: "steer" });
input("queue this");
assert.equal(key("Enter", { ...MOD, shiftKey: true }).prevented, true);
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "queue this", followUp: "queue" });
appState.settings.followUpBehavior = "queue";
input("waits by default");
key("Enter");
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "waits by default", followUp: "queue" });
input("steers this once");
key("Enter", { ...MOD, shiftKey: true });
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "steers this once", followUp: "steer" });
input("");
assert.equal(ta.props.placeholder, "Queue for after this turn…");
// A model that can't be steered (an agent CLI that takes nothing mid-turn): both keys queue, and it says so.
setModel({ providerName: "Slow CLI", steers: false });
assert.equal(ta.props.placeholder, "Queue for after this turn…");
const cantHintFrom = renderedText.length;
input("no steering here");
assert.ok(renderedText.slice(cantHintFrom).includes("Queue: runs after this turn") && !renderedText.slice(cantHintFrom).includes("Steer: joins this turn at its next step"), "the send button's hint offers only queueing");
key("Enter", { ...MOD, shiftKey: true });
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "no steering here", followUp: "queue" });
appState.settings.followUpBehavior = undefined as any;
input("nor this");
key("Enter");
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "nor this", followUp: "queue" });
setModel({});
appState.settings.followUpBehavior = "queue";
// Nothing typed: mod+shift+enter sends the first queued message that isn't already steering.
const sendsBefore = sends;
key("Enter", { ...MOD, shiftKey: true });
assert.equal(sends, sendsBefore);
assert.deepEqual(calls.at(-1), { method: "session.sendQueuedNow", params: { id: "f", queueId: 2 } });
// Custom bindings, explicit unbinding and a pending chord take precedence over the queue shortcut.
input("keep this draft");
for (const binding of [null, "app:interrupt"]) {
    applyKeybindingsFile({ path: "/test/keybindings.json", text: JSON.stringify({ bindings: [{ context: "Global", bindings: { "mod+shift+enter": binding } }] }) });
    key("Enter", { ...MOD, shiftKey: true });
    assert.equal(sends, sendsBefore);
    assert.equal(ta.props.value, "keep this draft");
}
applyKeybindingsFile({ path: "/test/keybindings.json", text: JSON.stringify({ bindings: [{ context: "Global", bindings: { "mod+shift+enter t": "app:interrupt" } }] }) });
assert.equal(key("Enter", { ...MOD, shiftKey: true }).prevented, true);
assert.equal(sends, sendsBefore);
key("t");
assert.equal(sends, sendsBefore);
// Moved to another key: that key sends the other way, and the send button says so.
applyKeybindingsFile({ path: "/test/keybindings.json", text: JSON.stringify({ bindings: [{ context: "Chat", bindings: { "alt+s": "chat:submitOtherWay" } }] }) });
assert.equal(key("s", { altKey: true }).prevented, true);
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "keep this draft", followUp: "steer" });
input("titled");
// Said to a screen reader as it was in the tooltip; shown in the hint over the button.
assert.ok(nodes.some((n) => typeof n.props["aria-description"] === "string" && n.props["aria-description"].endsWith(`-click or ${shortcut("chat:submitOtherWay")!.replace(/^([⌘⌥⇧⌃]+)\+/, "$1")} to steer instead.`)), "the send button names the moved key");
applyKeybindingsFile({ path: "/test/keybindings.json", text: JSON.stringify({ bindings: [{ context: "Global", bindings: { "mod+shift+enter": null } }] }) });
assert.ok(nodes.some((n) => typeof n.props["aria-description"] === "string" && n.props["aria-description"].endsWith("-click to steer instead.")), "an unbound key isn't named");
applyKeybindingsFile({ path: "/test/keybindings.json" });
// The opposite-send shortcut still works with file suggestions open.
input("@queue-file");
await Bun.sleep(80);
replies.at(-1)!.resolve(["queue-file.ts"]);
await Bun.sleep(0);
assert.equal(ta.props["aria-expanded"], true);
assert.equal(key("Enter", { ...MOD, shiftKey: true }).prevented, true);
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "@queue-file", followUp: "steer" });
// Moved to Mod+Enter, it still sends with the suggestions open: only a plain Enter takes the suggestion.
applyKeybindingsFile({ path: "/test/keybindings.json", text: JSON.stringify({ bindings: [{ context: "Chat", bindings: { "mod+enter": "chat:submitOtherWay" } }] }) });
input("@queue-again");
await Bun.sleep(80);
replies.at(-1)!.resolve(["queue-file.ts"]);
await Bun.sleep(0);
assert.equal(ta.props["aria-expanded"], true);
assert.equal(key("Enter", MOD).prevented, true);
await Bun.sleep(0);
assert.deepEqual(sent.at(-1), { text: "@queue-again", followUp: "steer" });
applyKeybindingsFile({ path: "/test/keybindings.json" });
input("");
appState.settings.followUpBehavior = undefined;
setWorking(false);
// Esc stops a goal of the loop here between its turns (a check or a retry coming): it pauses it. Not a paused one, or a CLI's.
const stopsBefore = interrupts;
key("Escape");
assert.equal(interrupts, stopsBefore);
for (const state of ["checking", "waiting", "active"]) {
    setGoal({ condition: "the tests pass", state, judge: "model" });
    assert.equal(key("Escape").prevented, true);
}
assert.equal(interrupts, stopsBefore + 3);
const stop = nodes.findLast((n) => n.props.class === "send-btn send-stop");
assert.equal(stop?.props["aria-label"], "Pause the goal");
assert.ok(renderedText.includes("Pause the goal"), "its hint says so, with the key");
for (const g of [{ state: "paused", judge: "model" }, { state: "active", judge: "native" }]) {
    setGoal({ condition: "the tests pass", ...g });
    key("Escape");
}
assert.equal(interrupts, stopsBefore + 3);
setGoal(undefined);
// No status row while a turn runs: the turn's live line says what it's doing; the box keeps its height,
// and "esc" is the stop button's hint, not a chip beside it.
setWorking(true);
assert.equal(nodes.filter((n) => n.props.class === "c-status").length, 0, "no status row");
assert.ok(!renderedText.includes("Running bun test"), "the composer doesn't say what the turn is doing");
assert.equal(nodes.filter((n) => String(n.props.class).startsWith("c-alt")).length, 0, "no esc chip beside the stop button");
assert.ok(renderedText.includes("esc"), "the stop button's hint names the key");
setActivity({ label: "Compacting", since: Date.now() - 2000, idle: true });
assert.ok(!renderedText.includes("Compacting"), "nor an idle compaction (the transcript's live line does)");
setActivity({ label: "Running bun test", since: Date.now() });
setWorking(false);
// No mention button: typing @ opens the file menu.
assert.ok(!nodes.some((n) => n.props["aria-label"] === "Mention a file"));
// Exercise the actual Home submit handler through the run-sheet controller.
const sessionSends = sends;
setSession(undefined);
// Home, before a session: @ searches the project's files (and asks no session for MCP resources).
{
    const before = calls.length;
    input("@READ");
    await Bun.sleep(80);
    assert.deepEqual(calls.slice(before).map((c) => [c.method, c.params]), [["fs.mentions", { cwd: "/workspace", query: "READ" }], ["suggestions.find", { cwd: "/workspace", query: "READ" }]]);
    // Over the session's own connection: its machine's files, when it's another machine's.
    assert.ok(askedFor.length > 0, "fs.mentions asked over rpcFor");
    // Each over the connection of the session on screen, sessions' and Home's alike.
    assert.ok(askedFor.some(([, on]) => on !== undefined), "asked in a session");
    for (const [asked, on] of askedFor) assert.equal(asked, on, "over the connection of the session on screen");
    replies.at(-1)!.resolve(["README.md"]);
    await Bun.sleep(0);
    assert.equal(ta.props["aria-expanded"], true);
    assert.ok(renderedText.includes("README.md"));
    key("Enter");
    assert.equal(ta.props.value, "@README.md ");
    input("");
}
const models = ["mock:a", "mock:b"];
for (const picks of [[], models.slice(0, 1)]) {
    setComparePicks(picks);
    input("Wait for another model");
    key("Enter");
    assert.equal(ta.props.value, "Wait for another model");
    assert.equal(runs.length, 0);
    assert.equal(sends, sessionSends);
}
// The view loads on first use. A request delayed by a slow connection is valid only for the Home that made it.
for (const change of ["draft", "models", "branch", "folder"]) {
    const ready = Promise.withResolvers<void>();
    waitingForSheet = ready.promise;
    setComparePicks(models);
    startsFrom = "release/2";
    input("Wait for the comparison view");
    key("Enter");
    if (change === "draft") input("This is a new draft");
    if (change === "models") comparison.toggle("mock:b");
    if (change === "branch") startsFrom = "main";
    if (change === "folder") setHomeCwd("/elsewhere");
    ready.resolve();
    await Bun.sleep(0);
    assert.equal(runs.length, 0, change);
    assert.equal(ta.props.value, change === "draft" ? "This is a new draft" : "Wait for the comparison view");
    setHomeCwd("/workspace");
    waitingForSheet = undefined;
}
const success: RunResult = { ok: true, model: models[0]!, modelName: "A", sessionId: "run-a", branch: "run-a", path: "/workspace/run-a" };
const failure: RunResult = { ok: false, model: models[1]!, modelName: "B", error: "Unavailable" };
for (const results of [[failure, failure], [success, success], [success, failure]]) {
    // Separate user edits from the preceding clear's millisecond timestamp.
    await Bun.sleep(2);
    setComparePicks(models);
    startsFrom = "release/2";
    const prompt = `Compare ${results.filter((r) => r.ok).length} successes`;
    input(prompt);
    composerStorage.flush();
    assert.equal(persisted().draft("home"), prompt);
    assert.ok(nodes.some((n) => n.props["aria-label"] === "Send to 2 models"));
    key("Enter");
    assert.deepEqual(runs.at(-1)!.request, { path: "/workspace", models, text: prompt, attachments: [], mode: "default", from: "release/2" });
    runs.at(-1)!.response.resolve({ results });
    await Bun.sleep(0);
    runSheet.close();
    await Bun.sleep(0);
    const ok = results.some((r) => r.ok);
    assert.equal(ta.props.value, ok ? "" : prompt);
    assert.equal(persisted().draft("home"), ok ? "" : prompt);
    assert.equal(composerStorage.history("home").includes(prompt), ok);
    assert.equal(persisted().history("home").includes(prompt), ok);
    assert.deepEqual(comparePicks(), ok ? undefined : models);
    assert.equal(startsFrom, ok ? undefined : "release/2", "the branch picked holds for one run, and stays when none started");
    if (ok) {
        key("ArrowUp");
        assert.equal(ta.props.value, prompt);
    }
}
assert.equal(sends, sessionSends); // Multi-model sends never use session.send.
await Bun.sleep(2);
setComparePicks(models);
startsFrom = "release/2";
input("Pending comparison");
key("Enter");
input("Newer Home draft");
startsFrom = "picked-later";
runs.at(-1)!.response.resolve({ results: [success] });
await Bun.sleep(0);
runSheet.close();
await Bun.sleep(0);
assert.equal(ta.props.value, "Newer Home draft", "late run completion preserves the textarea");
assert.equal(startsFrom, "picked-later", "late run completion preserves a newer worktree choice");
assert.equal(persisted().draft("home"), "Newer Home draft", "late run completion preserves storage");
assert.equal(persisted().history("home").at(-1), "Pending comparison");
// A known mismatch stops every model. Change the selection and resend the same draft.
setComparePicks(["mock:a", "mock:text"]);
const beforeImage = runs.length;
input("Compare these screenshots");
ta.props.onPaste({ clipboardData: { files: [{ name: "image.png" }], getData: () => "" }, preventDefault: noop });
await Bun.sleep(0);
key("Enter");
assert.equal(runs.length, beforeImage);
assert.equal(sends, sessionSends);
assert.equal(ta.props.value, "Compare these screenshots");
assert.deepEqual(comparePicks(), ["mock:a", "mock:text"]);
comparison.toggle("mock:text");
comparison.toggle("mock:b");
key("Enter");
assert.equal(runs.length, beforeImage + 1);
assert.deepEqual(runs.at(-1)!.request.attachments.map((a) => a.name), ["image.png"]);
runs.at(-1)!.response.resolve({ results: [success, success] });
await Bun.sleep(0);
runSheet.close();
await Bun.sleep(0);
const list = { scrollTop: 20, getBoundingClientRect: () => ({ top: 100, bottom: 200 }) };
revealMenuOption(list as any, { getBoundingClientRect: () => ({ top: 190, bottom: 220 }) } as any);
assert.equal(list.scrollTop, 40);
revealMenuOption(list as any, { getBoundingClientRect: () => ({ top: 80, bottom: 110 }) } as any);
assert.equal(list.scrollTop, 20);
// A list whose bottom edge fades (its scroll padding): the row stops above the fade, not under it.
{
    const before = (globalThis as any).getComputedStyle;
    (globalThis as any).getComputedStyle = () => ({ scrollPaddingBottom: "30px" });
    revealMenuOption(list as any, { getBoundingClientRect: () => ({ top: 150, bottom: 180 }) } as any);
    assert.equal(list.scrollTop, 30, "a row under the fade is scrolled clear of it");
    (globalThis as any).getComputedStyle = before;
}
// A comment edited (here or in another window) while its message is on the way keeps the new text.
{
    setComparePicks(undefined);
    setSession("c");
    await Bun.sleep(0);
    const id = "c";
    const comment = (cid: string, text: string) => ({ id: cid, path: "a.ts", start: { side: "new" as const, line: 1 }, end: { side: "new" as const, line: 1 }, text, snippet: "@@ -1,1 +1,1 @@\n+x", created: 1 });
    commentStore.add(id, comment("sent", "Original text"));
    commentStore.add(id, comment("unchanged", "Also sent"));
    const gate = Promise.withResolvers<void>();
    holdSend = gate.promise;
    input("With comments");
    key("Enter");
    await Bun.sleep(0);
    assert.ok(sent.at(-1)!.text.includes("Original text") && sent.at(-1)!.text.includes("Also sent"));
    commentStore.edit(id, "sent", "NEW UNSENT TEXT");
    commentStore.add(id, comment("later", "Added meanwhile"));
    gate.resolve();
    holdSend = undefined;
    await Bun.sleep(0);
    assert.deepEqual(commentStore.list(id).map((c) => [c.id, c.text]), [["sent", "NEW UNSENT TEXT"], ["later", "Added meanwhile"]]);
}
// With screenshots pasted in, / still opens the commands; one that would drop them says so, and the others run with them.
{
    let pastePrevented = false;
    ta.props.onPaste({ clipboardData: { files: [{ name: "one.png" }, { name: "two.png" }, { name: "three.png" }], getData: () => "" }, preventDefault: () => { pastePrevented = true; } });
    await Bun.sleep(0);
    assert.ok(pastePrevented);
    const warnings = () => nodes.filter((n) => n.props.class === "suggest-desc warn").length;
    const warned = warnings();
    input("/");
    assert.equal(ta.props["aria-expanded"], true, "the / menu opens with images attached");
    assert.ok(nodes.some((n) => n.props.role === "option" && n.props["aria-selected"]));
    assert.equal(warnings(), warned + 1, "/compact says it doesn't take attachments");
    // Picked from part of its name, it's filled in and waits for what follows it; Enter again sends it.
    const before = sent.length;
    input("/hel");
    key("Enter");
    await Bun.sleep(0);
    assert.equal(ta.props.value, "/help ");
    assert.equal(sent.length, before, "picking a command doesn't send it");
    key("Enter");
    await Bun.sleep(0);
    assert.equal(sent.at(-1)!.text.trim(), "/help");
    assert.deepEqual((sentAttachments.at(-1) as { name: string }[]).map((a) => a.name), ["one.png", "two.png", "three.png"], "the command goes with the images");
    assert.equal(ta.props.value, "");
}
// A steer handed back (Esc before the CLI took it) waits while a command is being typed (it would be its arguments, or
// its shell input) and while a send is under way (that send couldn't clear what it sent); then it goes after what's typed.
{
    input("/init");
    setHandedBack({ text: "and then deploy", after: true });
    assert.equal(ta.props.value, "/init", "not into a command being typed");
    input("!pwd");
    assert.equal(ta.props.value, "!pwd", "nor into a shell command");
    input("half a thought");
    assert.equal(ta.props.value, "half a thought\n\nand then deploy", "once it's no command, after what's typed");
    input("");
    const gate = Promise.withResolvers<void>();
    holdSend = gate.promise;
    input("my prompt");
    key("Enter");
    await Bun.sleep(0);
    setHandedBack({ text: "left one", after: true });
    assert.equal(ta.props.value, "my prompt", "not while its send is under way");
    gate.resolve();
    holdSend = undefined;
    await Bun.sleep(0);
    assert.ok(sent.at(-1)!.text.startsWith("my prompt"));
    assert.equal(ta.props.value, "left one", "the sent prompt cleared, then the steer");
    input("");
    tick();
}
// A card that takes the box's words (a question's own answer): Enter answers it, not the agent, and the box clears.
{
    input("half a prompt");
    setAsks([{ kind: "question", id: "q1" }]);
    await Bun.sleep(0);
    assert.ok(cardBox, "the card gets the box");
    const answered: string[] = [];
    const offer = (id: string, formText = false) => cardBox.offer({ id, formText, placeholder: "Type your own answer…", send: "Answer", attach: false, answer: async (t: string) => (answered.push(t), true) });
    let end = offer("q1");
    assert.equal(ta.props.placeholder, "Type your own answer…");
    assert.equal(ta.props.value, "", "an unfinished prompt waits under the card's answer");
    // A review comment waiting for the next message is no answer: an empty box sends nothing.
    commentStore.add("c", { id: "pending", path: "a.ts", start: { side: "new", line: 1 }, end: { side: "new", line: 1 }, text: "Later", snippet: "@@ -1,1 +1,1 @@\n+x", created: 1 });
    key("Enter");
    await Bun.sleep(0);
    assert.deepEqual(answered, [], "nothing went to the card");
    const before = sends;
    input("   ");
    key("Enter");
    await Bun.sleep(0);
    assert.deepEqual(answered, [], "spaces alone leave an ordinary question unanswered");
    input("!green tea");
    key("Enter");
    await Bun.sleep(0);
    assert.deepEqual(answered, ["!green tea"], "a leading ! is part of the answer");
    assert.equal(sends, before, "nothing went to the agent");
    assert.equal(ta.props.value, "");
    // Skipped with words typed: they don't come back for the next card, or as a message.
    input("for q1 only");
    setAsks([{ kind: "question", id: "q2" }]);
    end();
    end = offer("q2", true);
    assert.equal(ta.props.value, "", "the next card starts empty");
    input("   ");
    key("Enter");
    await Bun.sleep(0);
    assert.deepEqual(answered, ["!green tea", "   "], "a literal form can ask for spaces");
    assert.equal(sends, before, "form text stays out of chat");
    assert.equal(ta.props.value, "");
    // A queued message handed back to edit isn't put in the answer: it's in the session's draft, under the card's.
    setHandedBack({ text: "queued one" });
    await Bun.sleep(0);
    assert.equal(ta.props.value, "", "not in the card's answer");
    // Gone, the box sends to the agent again, with the prompt as it was.
    end();
    setAsks([]);
    assert.notEqual(ta.props.placeholder, "Type your own answer…");
    assert.equal(ta.props.value, "queued one\nhalf a prompt", "the prompt as it was, with the handed-back message");
    input("");
}
// A question accepts a PDF for the agent to open. The same PDF in an ordinary message still needs model support.
{
    const attach = async () => {
        ta.props.onPaste({ clipboardData: { files: [{ name: "one.pdf" }], getData: () => "" }, preventDefault: noop });
        await Bun.sleep(0);
    };
    setModel({ supportsPdf: false });
    await attach();
    assert.match(chips.blocked ?? "", /can't read PDFs/);
    assert.equal(chips.readsPdf, false);
    setAsks([{ kind: "question", id: "pdf" }]);
    await Bun.sleep(0);
    const answers: string[][] = [];
    const end = cardBox.offer({ id: "pdf", placeholder: "Type your answer…", send: "Answer", attach: true,
        answer: async (_text: string, files: { name: string }[]) => (answers.push(files.map((f) => f.name)), true) });
    await attach();
    assert.equal(chips.blocked, undefined);
    assert.equal(chips.readsPdf, true);
    await cardBox.send();
    assert.deepEqual(answers, [["one.pdf"]]);
    end();
    setAsks([]);
    assert.match(chips.blocked ?? "", /can't read PDFs/);
    chips.onRemove(0);
    setModel({});
}
// Mid-sentence, a file selection advances past the separator. Enter sends
// the resulting message instead of taking the very same file again.
setSession("files");
tick();
input("see @fo please");
ta.selectionStart = ta.selectionEnd = "see @fo".length;
ta.props.onClick();
await Bun.sleep(85);
replies.at(-1)!.resolve(["foo.ts"]);
await Bun.sleep(0);
key("Enter");
tick();
assert.equal(ta.props.value, "see @foo.ts please");
assert.equal(ta.selectionStart, "see @foo.ts ".length);
await Bun.sleep(85);
assert.equal(ta.props["aria-expanded"], false);
key("Enter");
await Bun.sleep(0);
assert.equal(sent.at(-1)!.text, "see @foo.ts please");
// A path already in a draft doesn't open a menu as the session changes.
input("see @foo.ts");
const lookupCount = replies.length;
setSession("another");
setSession("files");
tick();
assert.equal(ta.props.value, "see @foo.ts");
await Bun.sleep(85);
assert.equal(replies.length, lookupCount);
input("");
// Home switches folders without replacing its draft or waiting for commands.list.
setSession(undefined);
holdCommands = true;
setHomeCwd("/project-a");
input("@file");
await Bun.sleep(80);
replies.at(-1)!.resolve(["a-file.ts"]);
await Bun.sleep(0);
assert.ok(ta.props["aria-activedescendant"]);
setHomeCwd("/project-b");
assert.equal(ta.props["aria-activedescendant"], undefined, "old project's suggestions disappear immediately");
await Bun.sleep(80);
assert.equal(calls.filter((c) => c.method === "fs.mentions").at(-1)!.params.cwd, "/project-b");
const oldProjectReply = replies.at(-1)!;
setHomeCwd("/project-c");
await Bun.sleep(80);
const current = replies.at(-1)!;
current.resolve(["c-file.ts"]);
await Bun.sleep(0);
oldProjectReply.resolve(["b-file.ts"]);
await Bun.sleep(0);
key("Enter");
assert.equal(ta.props.value, "@c-file.ts ", "late suggestions from the old project cannot replace current results");
// A question about a suggested task starts on its own: what was being written is stashed, and comes back.
input("!half a command");
setComposerAdd({ text: '@"A task" ', fresh: true });
assert.equal(ta.props.value, '@"A task" ');
assert.equal(composerAdd(), undefined);
input("");
key("s", MOD);
assert.equal(ta.props.value, "!half a command");
// Added to what's written, otherwise.
setComposerAdd({ text: "from the terminal" });
assert.equal(ta.props.value, "!half a command\n\nfrom the terminal");

// Only announce a change of presence. Switching sessions leaves the old
// session clear, and reconnecting restores a draft on the new connection.
setSession("draft-first");
setOpened(true);
const notices = () => calls.filter((c) => c.method === "session.draft").map((c) => [c.params.id, c.params.present]);
input("  ");
for (let i = 1; i <= 31; i++) input("x".repeat(i));
input("");
assert.deepEqual(notices(), [["draft-first", true], ["draft-first", false]]);
input("keep this");
setSession("draft-second");
assert.equal(ta.props.value, "");
input("and this");
assert.deepEqual(notices().slice(2), [["draft-first", true], ["draft-first", false], ["draft-second", true]]);
setOpened(false);
input("and this too");
setOpened(true);
dispose();
assert.deepEqual(notices().slice(5), [["draft-second", true], ["draft-second", false]]);
composerStorage.flush();
