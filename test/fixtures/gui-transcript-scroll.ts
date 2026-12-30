import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text, type Node } from "../helpers/gui-render";
import { AGAIN, anchoredTop, atBottom, FAR, STAGED, onBuildAgain, firstBelow, firstShown, firstWindow, keyed, lazyHeights, MORE_TURNS, placedAgain, restoredShown, positionCache, turnHeight, TURN_PAGE, type TurnKey } from "../../gui/src/lib/transcript-scroll";
import { createSteering } from "../../gui/src/state/steering";
import { GLIDE_MAX, glideFrom, liveLine, specialActivity } from "../../gui/src/lib/live-line";
import { finishEntrances, finishEntrancesIn } from "../../gui/src/lib/entrances";
import { ROOM_KEPT, ROOM_WRITTEN_MS, roomFor, roomLeft } from "../../gui/src/lib/follow";
import { BuiltFromEnd, DrawnAgain } from "../../gui/src/lib/reveal";
import { KeyedList } from "../../gui/src/lib/keyed-list";

// Real Solid effects/reconciliation; deterministic layout and browser scheduling
// at the DOM boundary let these regressions run without listening on a socket.
const frames = new Map<number, () => void>();
let sequence = 0;
const observers = new Map<() => void, Set<Node>>();
const raf = (fn: (now: number) => void) => { frames.set(++sequence, fn); return sequence; };
// Each flush is the next frame, 16ms on (performance.now()'s clock, as in a browser).
let clock = performance.now();
const flush = () => { const pending = [...frames.values()]; frames.clear(); clock = Math.max(clock + 16, performance.now()); pending.forEach((fn) => fn(clock)); };
/** Tasks (setTimeout), run when settle() lets the page go on: frames and tasks in turn until none is left. */
const tasks: (() => void)[] = [];
const settle = () => { for (let i = 0; i < 100 && (frames.size || tasks.length); i++) { flush(); tasks.splice(0).forEach((fn) => fn()); } };
const resize = (target?: Node) => observers.forEach((targets, fn) => { if (!target || targets.has(target)) fn(); });
const cache = positionCache();
let reduced = false;
const prefs = { motion: "smooth" };
/** The column's MutationObserver: mutate() is its content changing, now. */
const mutations = new Set<() => void>();
const mutate = () => mutations.forEach((fn) => fn());
/** Window listeners (a pointer's lift); pointerUp() lifts it. */
const lifts = new Map<string, Set<() => void>>();
const pointerUp = () => [...(lifts.get("pointerup") ?? [])].forEach((fn) => fn());
/** The page's own: a press (on `target`), a key with nothing focused (its target the body). */
const windowEvent = (type: string, e: Record<string, unknown>) => [...(lifts.get(type) ?? [])].forEach((fn) => (fn as (e: unknown) => void)({ ...e }));
const body = { tag: "body" };
/** Whether this conversation's pane is the one shown (not parked under another). */
let paneFocused = true;
let restoredOpen = false;
let root = node("root");
let top = 0;
let scrollWrites = 0;
let viewportHeight = 500;
let partShift = 30;
const turnHeights = new Map<string, number>();
/** A far turn (data-far) keeps the size it was skipped at, if one is set here, whatever it would be drawn at now. */
const skippedAt = new Map<string, number>();
let omitPromptPart = false;
let rowAnchors: "prose" | "tool" | undefined;
let rowShift = 0;
/** The composer told the conversation its next change of the dock's height is it opening or closing its large size. */
let dockGlide = false;
/** Some streamed text is still coming out (lib/reveal.ts revealing()). */
let revealingNow = false;
/** Words came out a moment ago (lib/reveal.ts wordsFlowing(): a signal, as there, so what waits for the words to stop hears it). */
const [flowingNow, setFlowingNow] = solid.createSignal(true);
const has = (n: Node, cls: string) => n.props.class?.split(" ").includes(cls);
const height = (n: Node): number => n.props["data-staged"] !== undefined ? 0 : n.props["data-turn"] ? (n.props["data-far"] !== undefined ? skippedAt.get(n.props["data-turn"]) : undefined) ?? turnHeights.get(n.props["data-turn"]) ?? 200 : has(n, "earlier") ? 50 : has(n, "transcript-end") ? (n.props.style?.["--dock-h"] ? parseFloat(n.props.style["--dock-h"]) + 28 : 500) : has(n, "transcript-room") ? parseFloat(n.props.style?.height ?? "0") : n.children.reduce((sum, child) => sum + height(child), 0);
/** Where a running glide draws a row of the column (and what's in it): shiftNow down, if it's one the glide moves. */
const drawn = (n: Node): number => {
    for (let x: Node | undefined = n; x && !has(x, "transcript-col"); x = x.parent) if (glides.some((g) => g.el === x && g.anim.playState === "running")) return shiftNow;
    return 0;
};
const absolute = (n: Node): number => {
    if (!n.parent || has(n, "transcript-col")) return 0;
    return absolute(n.parent) + n.parent.children.slice(0, n.parent.children.indexOf(n)).reduce((sum, child) => sum + height(child), 0);
};
const matches = (n: Node, selector: string) => selector.split(", ").some((s) => {
    if (s.startsWith(".")) return has(n, s.slice(1));
    const match = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    return !!match && n.props[match[1]!] !== undefined && (match[2] === undefined || n.props[match[1]!] === match[2]);
});
/** The glides (Transcript.tsx pin), one per row moved: where each starts, and the translate a running one is at now. */
const glides: { el: Node; from: number; duration: number; anim: { playState: string; cancel(): void } }[] = [];
/** The far-turn observer (Transcript.tsx): what it watches, how, and its callback (report() says what's near). */
const io = { targets: new Set<Node>(), options: undefined as any, cb: undefined as undefined | ((entries: any[]) => void) };
/** The other one: whether a turn is within reach (KEEP_SCREENS), its content let go of a while after it isn't. */
const reach = { targets: new Set<Node>(), options: undefined as any, cb: undefined as undefined | ((entries: any[]) => void) };
/** Each turn's `gone` (TurnView's prop): only its box left, at the size it was drawn at. */
const goneOf = new Map<string, () => boolean>();
let shiftNow = 0;
/** The conversation's moves while the panels slide (Transcript.tsx hold): what each translates from, and its timing. */
const slides: { from: string; options: { duration: number; easing?: string }; anim: { playState: string; startTime?: number } }[] = [];
/** How many times a turn's box was measured, and the column searched for a turn by id. */
let turnRects = 0;
let turnSearches = 0;
/** How many times the page was asked what's at a point: a hit test each. */
let hitTests = 0;
const decorate = (n: Node): any => Object.assign(n, {
    animate: (keyframes: { transform: string }[], options: { duration: number; easing?: string }) => {
        const startAt = (steps: { transform: string }[]) => Number(/translateY\((-?[\d.]+)px\)/.exec(steps[0]!.transform)?.[1]);
        let from = startAt(keyframes);
        const anim = {
            playState: "running", startTime: undefined as number | undefined, currentTime: 0, cancel() { anim.playState = "idle"; },
            effect: {
                // How far along a running move is: where shiftNow has it.
                getComputedTiming: () => ({ progress: 1 - shiftNow / from }),
                updateTiming() {},
                setKeyframes(steps: { transform: string }[]) { from = startAt(steps); glides.push({ el: n, from, duration: options.duration, anim }); },
            },
        };
        if (keyframes[0]!.transform.startsWith("translate(")) {
            slides.push({ from: keyframes[0]!.transform, options, anim });
            return anim;
        }
        glides.push({ el: n, from, duration: options.duration, anim });
        return anim;
    },
    getBoundingClientRect: () => has(n, "transcript") ? { top: 0, bottom: viewportHeight, height: viewportHeight } : (n.props["data-turn"] && turnRects++, { top: absolute(n) - top + drawn(n), bottom: absolute(n) - top + drawn(n) + height(n), height: height(n) }),
    querySelectorAll: (selector: string) => all(n).slice(1).filter((child) => matches(child, selector)),
    querySelector: (selector: string) => (selector.startsWith("[data-turn") && turnSearches++, all(n).slice(1).find((child) => matches(child, selector))),
    // Jumps are ours, a step a frame: the browser's smooth scroll isn't asked for.
    scrollTo: (options: any) => { assert.notEqual(options.behavior, "smooth"); (n as any).scrollTop = options.top; },
    classList: { add() {}, remove() {}, contains: (cls: string) => has(n, cls) },
    contains: (other: Node) => { for (let x: Node | undefined = other; x; x = x.parent) if (x === n) return true; return false; },
    hasAttribute: (name: string) => n.props[name] !== undefined,
    /** Its listeners (the capture phase's included), by type: listeners.click(event) dispatches one. */
    listeners: {} as Record<string, (e: any) => void>,
    addEventListener: (type: string, fn: (e: any) => void) => { (n as any).listeners[type] = fn; },
    removeEventListener: (type: string) => { delete (n as any).listeners[type]; },
    removeAttribute: (name: string) => { delete n.props[name]; },
    setAttribute: (name: string, value: string) => { n.props[name] = value; },
    toggleAttribute: (name: string, force: boolean) => { if (force) n.props[name] = ""; else delete n.props[name]; return force; },
});
const elements = (n?: Node) => (n?.children ?? []).filter((c) => c.tag !== "#text");
const create = (tag: string): any => {
    const n = decorate(renderer.createElement(tag));
    Object.defineProperties(n, {
        dataset: { get: () => ({ turn: n.props["data-turn"], find: n.props["data-find"] }) },
        scrollTop: { get: () => top, set: (value) => { scrollWrites++; top = Math.max(0, Math.min(value, height(n) - viewportHeight)); } },
        scrollHeight: { get: () => height(n) }, clientHeight: { get: () => viewportHeight },
        lastElementChild: { get: () => elements(n).at(-1) ?? null },
        // Its place in its parent by layout (a translate isn't counted), each element its children's offsetParent.
        offsetParent: { get: () => (n.parent && "offsetTop" in n.parent ? n.parent : null) },
        offsetTop: { get: () => n.parent ? n.parent.children.slice(0, n.parent.children.indexOf(n)).reduce((sum, child) => sum + height(child), 0) : 0 },
        offsetHeight: { get: () => height(n) },
        parentElement: { get: () => n.parent ?? null },
        isConnected: { get: () => { let x: Node = n; while (x.parent) x = x.parent; return x === root; } },
        previousElementSibling: { get: () => { const s = elements(n.parent); return s[s.indexOf(n) - 1] ?? null; } },
    });
    return n;
};
const [jump, setJump] = solid.createSignal<any>();
let delayedJump: (() => void) | undefined;
const queries: string[] = [];
const [findShown, setFindShown] = solid.createSignal(false);
const [panelHold, setPanelHold] = solid.createSignal<any>();
let findProps: any;
/** Each turn's work-log toggle (TurnView's onToggleWork), by turn id. */
const workToggles = new Map<string, (el: any, toggle: () => void) => void>();
/** Each turn's onFold (TurnView calls it as its work, faded out, folds away). */
const onFolds = new Map<string, (el: any, fold: () => void) => void>();
/** state/app.ts loadEarlier and loadEarlierTo: what a test has them do. */
let loadMore: (h: any, how: any) => Promise<boolean> = async () => false;
let loadTo: (h: any, key: TurnKey) => Promise<boolean> | undefined = () => undefined;
/** state/app.ts onRenew: what each mounted conversation does when its session comes again, by session id. */
const renews = new Map<string, () => (() => void) | void>();
/** state/app.ts onReset: what each mounted conversation does once its turns are replaced (a rewind), by session id. */
const resets = new Map<string, () => void>();
/** The work log each turn was last drawn with open or not (TurnView's workOpen), by turn id. */
const workOpen = new Map<string, boolean>();
/** Whether each turn's work stays open as it ends (TurnView's keepWorkOpen), by turn id. */
const keepOpen = new Map<string, () => boolean>();
/** What the conversation let go of (state/app.ts forgetEarlier): how many turns it kept each time. */
const forgets: number[] = [];
const scope = {
    loadEarlier: (h: any, how: any) => loadMore(h, how),
    forgetEarlier: (_h: any, keep: number) => void forgets.push(keep),
    transcriptMounted: () => {},
    loadTurn: async () => {},
    rpc: { call: async () => ({ matches: [] }) },
    loadEarlierTo: (h: any, key: TurnKey) => loadTo(h, key),
    onRenew: (h: any, fn: () => (() => void) | void) => (renews.set(h.id, fn), () => renews.delete(h.id)),
    onReset: (h: any, fn: () => void) => (resets.set(h.id, fn), () => resets.delete(h.id)),
    keyed, placedAgain,
    setFollowing() {},
    renderer: { ...solid, ...renderer, createElement: create },
    AGAIN, anchoredTop, atBottom, FAR, STAGED, onBuildAgain, firstBelow, firstWindow, lazyHeights, MORE_TURNS, restoredShown, turnHeight, window: { innerHeight: 500 }, transcriptPositions: cache, PAGE: TURN_PAGE, prefs, GLIDE_MAX, glideFrom, createSteering, liveLine, specialActivity, revealing: () => revealingNow, wordsFlowing: flowingNow, finishEntrances, finishEntrancesIn, DrawnAgain, BuiltFromEnd, KeyedList,
    // The glide for each new line, as before (lib/follow.ts); the room it follows in is tried below, on its own.
    FOLLOW_ROOM: false, roomFor, roomLeft, ROOM_KEPT, ROOM_WRITTEN_MS,
    LiveLine: () => node("live-line"), Spinner: () => node("spinner"),
    // A running move draws what it's on shiftNow down; anything else isn't moved.
    getComputedStyle: (el?: any) => ({ transform: `matrix(1, 0, 0, 1, 0, ${glides.some((g) => g.el === el && g.anim.playState === "running") ? shiftNow : 0})`, overflowY: el?.overflowY ?? "visible" }),
    DOMMatrixReadOnly: class { m42: number; constructor(m: string) { this.m42 = Number(/, (-?[\d.]+)\)$/.exec(m)?.[1] ?? 0); } },
    motionMs: (ms: number) => (reduced || prefs.motion === "instant" ? 0 : ms),
    requestAnimationFrame: raf, cancelAnimationFrame: (id: number) => frames.delete(id),
    performance: { now: () => clock },
    MutationObserver: class {
        constructor(private cb: () => void) {}
        observe() { mutations.add(this.cb); }
        disconnect() { mutations.delete(this.cb); }
    },
    addEventListener: (type: string, fn: () => void) => { if (!lifts.has(type)) lifts.set(type, new Set()); lifts.get(type)!.add(fn); },
    removeEventListener: (type: string, fn: () => void) => lifts.get(type)?.delete(fn),
    IntersectionObserver: class {
        constructor(cb: (entries: any[]) => void, options: any) { io.cb = cb; io.options = options; }
        observe(target: Node) { io.targets.add(target); }
        unobserve(target: Node) { io.targets.delete(target); }
        // Its callback stays with it, as in WebKit, where an observer with a root outlives disconnect().
        disconnect() { io.targets.clear(); }
    },
    // The far turns' observer (lib/settling-observer.ts), as a plain one: when it lets go of its targets is its own test's.
    settlingObserver: (cb: (entries: any[]) => void, options: any) => {
        if (options.rootMargin !== "100% 0px") {
            reach.cb = cb;
            reach.options = options;
            return { observe: (target: Node) => reach.targets.add(target), unobserve: (target: Node) => reach.targets.delete(target), disconnect: () => reach.targets.clear(), wake() {} };
        }
        io.cb = cb;
        io.options = options;
        return { observe: (target: Node) => io.targets.add(target), unobserve: (target: Node) => io.targets.delete(target), disconnect: () => io.targets.clear(), wake() {} };
    },
    ResizeObserver: class {
        constructor(private cb: () => void) {}
        observe(target: Node) { if (!observers.has(this.cb)) observers.set(this.cb, new Set()); observers.get(this.cb)!.add(target); }
        disconnect() { observers.delete(this.cb); }
    },
    observeWorkRendering: () => () => {},
    matchMedia: () => ({ matches: reduced }), CSS: { escape: (s: string) => s },
    jumpTarget: jump, setJumpTarget: setJump, findOpen: findShown, panelHold, keysHere: (pane: { focused: () => boolean }) => pane.focused(), usePane: () => ({ focused: () => paneFocused, parked: () => !paneFocused, split: () => false, rightmost: () => true, share: () => 1, wasFocused: () => true }), shellLayout: () => ({ inspector: { open: false, mode: "dock", width: 360 } }),
    takeDockGlide: () => { const glides = dockGlide; dockGlide = false; return glides; }, GROW_MS: 240, GROW_EASE: "cubic-bezier(0.2, 0.8, 0.2, 1)",
    openFind() {}, setFindQuery(text: string) { queries.push(text); }, toast() { throw new Error("unexpected toast"); },
    sessionFind: (h: () => any) => ({
        earlier: () => h().view.earlier ?? 0,
        target: (pos: { index: number; later?: boolean }, land: (t: unknown) => void) => {
            const send = () => land(h().view.turns[pos.index]);
            if (pos.later) delayedJump = send;
            else send();
        },
    }),
    BAR_ROOM: 48,
    rewindTarget: { set() {} }, setRewindOpen() {}, ArrowDown: () => node("icon"), FindBar: (p: any) => { findProps = p; return node("find"); }, CardFoldsProvider: (p: any) => p.children,
    setTimeout(fn: () => void) { tasks.push(fn); return 0; },
    // What's at a point of the view: the row of the column laid out there.
    document: { body, elementFromPoint: (_x: number, y: number) => (hitTests++, all(root)).find((n) => n.parent && has(n.parent, "transcript-col") && absolute(n) - top <= y && y < absolute(n) - top + height(n)) ?? null },
    HTMLElement: { [Symbol.hasInstance]: (x: any) => !!x?.props },
    TurnView: (p: any) => {
        restoredOpen ||= p.workOpen;
        workOpen.set(p.turn.id, p.workOpen);
        keepOpen.set(p.turn.id, p.keepWorkOpen);
        workToggles.set(p.turn.id, p.onToggleWork);
        const n = create("article"); n.props["data-turn"] = p.turn.id;
        if (p.gone) goneOf.set(p.turn.id, p.gone);
        p.onElement?.(n, p.turn.id);
        onFolds.set(p.turn.id, p.onFold);
        if (omitPromptPart && p.turn.id === "turn-5") return n;
        const part = create("div"); part.props["data-find"] = "prompt";
        // Drawn where a running move on it or on its turn has it (the end of a turn settles each part on its own).
        part.getBoundingClientRect = () => ({ top: absolute(n) - top + drawn(part) + partShift, bottom: absolute(n) - top + drawn(part) + height(n), height: height(n) - partShift });
        renderer.insert(n, part);
        if (rowAnchors && p.turn.id === "turn-5") {
            part.props["data-find"] = "reply";
            for (let i = 0; i < 3; i++) {
                const row = create("div"); row.props["data-work-row"] = "sized";
                if (rowAnchors === "tool") row.props["data-find"] = `tool-${i}`;
                row.getBoundingClientRect = () => {
                    const at = absolute(n) - top + drawn(row) + partShift + rowShift + i * 40;
                    return { top: at, bottom: at + 40, height: 40 };
                };
                renderer.insert(part, row);
            }
        }
        return n;
    },
};
const transcriptSource = readFileSync(new URL("../../gui/src/components/Transcript.tsx", import.meta.url), "utf8").replace(/^import .*;\n/gm, "");
const Transcript = component(transcriptSource, "Transcript", scope);
/** Following a reply in room kept under it (lib/follow.ts). */
const TranscriptInRoom = component(transcriptSource, "Transcript", { ...scope, FOLLOW_ROOM: true });
const turns = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `turn-${i}`, prompt: { text: `prompt ${i}` } }));
const [aTurns, setATurns] = solid.createSignal(turns(45));
const a = { id: "a", view: { state: {}, get turns() { return aTurns(); } } };
const b = { id: "b", view: { state: {}, turns: turns(90) } };
/** Turns mounted in the first painted frame of the last mount (the rest come after: Transcript's grow), and its "Show earlier". */
let firstFrameTurns = 0;
let firstFrameEarlier: string | undefined;
const mount = (handle: any, runFrame = true, View = Transcript) => {
    top = 0;
    root = node("root");
    const dispose = renderer.render(() => View({ handle }), root);
    if (runFrame) {
        flush();
        firstFrameTurns = all(root).filter((n) => n.tag === "article").length;
        const earlier = all(root).find((n) => has(n, "earlier"));
        firstFrameEarlier = earlier && text(earlier).trim();
        settle();
    }
    return dispose;
};
const scroller = () => all(root).find((n) => has(n, "transcript"))!;
/** The reader scrolling (well after any write of ours: Transcript.tsx's ENGINE_MS). */
const scroll = (value: number) => { clock += 1000; (scroller() as any).scrollTop = value; scroller().props.onScroll(); };
/** The engine moving the scroll position at once, as WebKit does undoing a write of ours. */
const engineScroll = (value: number) => { (scroller() as any).scrollTop = value; scroller().props.onScroll(); };
const button = (cls: string) => all(root).find((n) => has(n, cls))!;
const turn = (id: string) => all(root).find((n) => n.props["data-turn"] === id) as any;
let dispose = mount(a);
try {
    // Opening at the end: a screen's worth of turns in the first frame, the rest of the page between frames after.
    const firstScreens = firstShown(aTurns().map(turnHeight), 40, true, 500);
    assert.ok(firstScreens > 1 && firstScreens < 40, `about two screens of turns, not the page: ${firstScreens}`);
    assert.equal(firstFrameTurns, firstScreens, "a session opening at its end paints its last turns first");
    assert.equal(firstFrameEarlier, "Show 5 earlier turns", "the turns still going in aren't offered as earlier ones");
    assert.equal(all(root).filter((n) => n.tag === "article").length, 40);
    assert.equal(top, 8050, "first visits follow the bottom");
    const pinnedWrites = scrollWrites;
    for (let i = 0; i < 20; i++) resize(scroller());
    assert.equal(scrollWrites, pinnedWrites, "unchanged pinned geometry must not write scroll position again");
    viewportHeight = 240; resize(scroller());
    assert.equal(top, 8310, "a pinned transcript follows a shorter scroller without content resizing");
    assert.equal(button("jump"), undefined);
    scroller().props.onScroll();
    viewportHeight = 500; resize(scroller());
    assert.equal(top, 8050, "a pinned transcript follows a taller scroller");
    scroll(1200);
    const anchorTop = turn("turn-10").getBoundingClientRect().top;
    viewportHeight = 240; resize(scroller());
    assert.equal(turn("turn-10").getBoundingClientRect().top, anchorTop, "resizing preserves an unstuck reader's anchor");
    assert.ok(button("jump"), "observing the scroller must not enable following");
    const anchorPartTop = turn("turn-10").children[0].getBoundingClientRect().top;
    partShift += 12; resize(scroller());
    assert.equal(turn("turn-10").children[0].getBoundingClientRect().top, anchorPartTop, "scroller resize restores the reading block after reflow");
    partShift -= 12; viewportHeight = 500; resize(scroller());
    // "Latest": a jump down of ours, a step a frame toward wherever the end is then.
    const jumpEnd = () => height(scroller()) - viewportHeight;
    const jumpFrom = top;
    button("jump").props.onClick();
    assert.equal(top, jumpFrom, "nothing moves until the next frame");
    flush(); scroller().props.onScroll();
    assert.ok(top > jumpFrom && top < jumpEnd(), "a step a frame, not all at once");
    const pendingWrites = scrollWrites;
    viewportHeight = 240; resize(scroller());
    assert.equal(scrollWrites, pendingWrites, "a change of size on the way writes nothing of its own: the jump goes on");
    flush(); scroller().props.onScroll();
    // What's below growing on the way (a turn skipped while far, drawn at its size): the motion goes on, from where
    // it is, toward the new end. The browser's smooth scroll, asked again, started over from standing still.
    const lastStep = (() => { const at = top; flush(); scroller().props.onScroll(); return top - at; })();
    turnHeights.set("turn-44", 900); resize(scroller());
    const grownAt = top;
    flush(); scroller().props.onScroll();
    assert.ok(top - grownAt > lastStep / 2, "growth below doesn't stall it: it keeps its pace, not starting over from still");
    settle(); scroller().props.onScroll();
    assert.equal(top, jumpEnd(), "it arrives at the end, wherever that went");
    assert.equal(button("jump"), undefined, "reaching the bottom resumes following");
    turnHeights.delete("turn-44"); viewportHeight = 500; resize(scroller());
    assert.equal(top, jumpEnd(), "ordinary following resumes after the jump completes, at once");
    for (const input of ["onWheel", "onTouchStart", "onPointerDown", "onKeyDown"]) {
        scroll(1200);
        button("jump").props.onClick();
        // A wheel or keys toward the end interrupt the jump too; up is a scroll away (checked with the glide below).
        scroller().props[input](input === "onWheel" ? { deltaY: 3 } : input === "onKeyDown" ? { key: "ArrowDown" } : undefined);
        const pendingInterruptedWrites = scrollWrites;
        flush(); viewportHeight = 240; resize(scroller());
        assert.equal(scrollWrites, pendingInterruptedWrites, `${input} stops the jump before its next step`);
        scroll(1000);
        const interruptedWrites = scrollWrites;
        viewportHeight = 240; resize(scroller());
        assert.equal(scrollWrites, interruptedWrites, `${input} interrupts the jump without resize pulling the reader back down`);
        assert.ok(button("jump"));
        viewportHeight = 500; resize(scroller());
    }
    scroll(0);
    resize(scroller());
    assert.equal(top, 0, "a user scroll wins over following on resize");
    const before = turn("turn-5").getBoundingClientRect().top;
    button("earlier").props.onClick();
    assert.equal(turn("turn-5").getBoundingClientRect().top, before, "paging including button removal preserves the old turn");
    // The rest of the page goes in a few at a time, each above the place read: it stays put.
    settle();
    assert.equal(turn("turn-5").getBoundingClientRect().top, before, "and stays put as the rest of the page goes in");
    resize();
    assert.equal(turn("turn-5").getBoundingClientRect().top, before, "resize does not fight the paging correction");
    scroller().props.onScroll();
    const writes = scrollWrites;
    resize();
    assert.equal(scrollWrites, writes, "no-op resize corrections must not cancel smooth scrolling");
    const partTop = turn("turn-5").children[0].getBoundingClientRect().top;
    partShift += 12; resize();
    assert.equal(turn("turn-5").children[0].getBoundingClientRect().top, partTop, "a work-log block stays put when the live head changes height");
    partShift -= 12; resize(); scroller().props.onScroll();
    const savedTop = top;
    dispose(); dispose = mount(b);
    assert.equal(top, 8050, "another session starts at its bottom");
    dispose(); dispose = mount(a);
    assert.equal(top, savedTop);
    assert.equal(all(root).filter((n) => n.tag === "article").length, 45, "page count restored across a keyed remount");
    dispose();
    setATurns(turns(125));
    dispose = mount(a);
    assert.equal(turn("turn-5").getBoundingClientRect().top, before, "background turns cannot page out the reading anchor");
    button("jump").props.onClick();
    settle(); scroller().props.onScroll();
    dispose(); setATurns(turns(130)); dispose = mount(a);
    assert.equal(top, 8050, "a session left at bottom follows new turns on return");
    assert.equal(all(root).filter((n) => n.tag === "article").length, 40, "showing its last page again, not all 120 it had shown");
    scroll(0); reduced = true;
    button("jump").props.onClick();
    assert.equal(top, height(scroller()) - viewportHeight, "OS reduced motion: the jump lands at once");
    scroll(0); reduced = false; prefs.motion = "instant";
    button("jump").props.onClick();
    assert.equal(top, height(scroller()) - viewportHeight, "app motion preference: the jump lands at once");
    scroll(0);
    prefs.motion = "smooth";
    button("jump").props.onClick();
    setJump({ sessionId: "a", index: 2, seg: 0, query: "prompt", role: "user" });
    flush(); resize(); scroller().props.onScroll();
    assert.equal(turn("turn-2").getBoundingClientRect().top, 48, "explicit search navigation wins over saved position");
    flush(); resize();
    assert.equal(turn("turn-2").getBoundingClientRect().top, 48);
    setJump({ sessionId: "a", index: 1, seg: 0, query: "stale", role: "user", later: true });
    assert.ok(delayedJump);
    scroll(0); setATurns(turns(131));
    assert.ok(frames.size > 0, "sending schedules a bottom jump");
    dispose();
    assert.equal(frames.size, 0, "disposing cancels stale frame work");
    assert.equal(observers.size, 0);
    dispose = mount(b);
    delayedJump();
    assert.deepEqual(queries, ["prompt"], "a late search result cannot open Find in the next transcript");
    dispose();
    dispose = mount(a, false);
    setATurns(turns(132)); flush(); settle(); scroll(0);
    assert.ok(button("jump"), "a send before initial restoration still enables scroll tracking");
    dispose();
    // Left partway up and come back: the turn above the one read gets taller between frames (an image in it getting
    // its size), after the place was put back and before anything says so. The next batch going in, or our write's
    // scroll event, mustn't take where that pushed the view for the place read: it would climb every time.
    dispose = mount(a);
    scroll(4000);
    const firstInView = () => all(root).find((n) => n.tag === "article" && n.getBoundingClientRect().bottom > 0) as any;
    const placeRead = [firstInView().props["data-turn"], firstInView().getBoundingClientRect().top];
    const aboveRead = `turn-${Number(placeRead[0].slice(5)) - 1}`;
    for (const via of ["the next batch", "a scroll event", "the next batch again"]) {
        dispose(); dispose = mount(b); dispose();
        turnHeights.set(aboveRead, 200);
        dispose = mount(a, false);
        flush(); // The first frame: the place read put back.
        // Batches go in (below the place read first, then above it), each time the place put back, until the turn above
        // has gone in.
        for (let i = 0; i < 20 && !turn(aboveRead); i++) { flush(); tasks.splice(0).forEach((fn) => fn()); }
        assert.ok(turn(aboveRead) && frames.size + tasks.length > 0, "the turn above went in, with batches still to come");
        turnHeights.set(aboveRead, 525);
        if (via === "a scroll event") scroller().props.onScroll();
        settle(); resize();
        assert.deepEqual([firstInView().props["data-turn"], firstInView().getBoundingClientRect().top], placeRead, `back again, growth above caught by ${via}: the same place`);
    }
    turnHeights.delete(aboveRead);
    dispose();
    // While a turn runs, growth at the end is written once, in the frame that grew (one of its own costs the page's whole
    // pipeline), and the column glides in from where it was.
    const live = { id: "live", view: { state: {}, turns: turns(45).map((t, i) => ({ ...t, status: i === 44 ? "running" : "done" })) } };
    dispose = mount(live);
    const bottom = () => height(scroller()) - viewportHeight;
    assert.equal(top, bottom(), "a running turn starts followed");
    let glideWrites = scrollWrites;
    turnHeights.set("turn-44", 420); resize();
    assert.equal(frames.size, 0, "no frame is asked for");
    assert.equal(top, bottom(), "growth is at the end in the frame it grew");
    assert.equal(scrollWrites, glideWrites + 1, "with one scrollTop write");
    // In sight: the end's room and the last turn (the one before is 420px above the view, more than the glide's 220).
    assert.deepEqual(glides.map((g) => g.el), [button("transcript-end"), turn("turn-44")], "and one glide, of only the rows in sight");
    assert.ok(!glides.some((g) => has(g.el, "transcript-col")), "not of the whole column: its cost doesn't grow with the conversation");
    assert.deepEqual(glides.map((g) => [g.from, g.duration]), [[220, 240], [220, 240]], "from where they were drawn, in 240ms");
    const first = glides.length;
    scroller().props.onScroll(); // Our own write's scroll event.
    assert.equal(button("jump"), undefined, "our own write keeps it pinned");
    // More growth while that glide runs: one motion, picked up where it is (drawn 100px down by now).
    shiftNow = 100;
    turnHeights.set("turn-44", 460); resize(); flush();
    assert.deepEqual(glides.slice(first).map((g) => g.anim), glides.slice(0, first).map((g) => g.anim), "the rows go on in the animations they have: a transform taken off and put back lays the column out");
    assert.ok(glides.every((g) => g.anim.playState === "running"));
    assert.equal(glides.at(-1)!.from, 140, "the next starts from where the last one was, plus the growth");
    shiftNow = 0; glides.forEach((g) => g.anim.cancel());
    scroller().props.onScroll();
    // A big jump starts no farther than 240px off.
    turnHeights.set("turn-44", 1460); resize(); flush();
    assert.equal(top, bottom());
    assert.equal(glides.at(-1)!.from, 240, "a glide never covers more than 240px");
    glides.forEach((g) => g.anim.cancel());
    scroller().props.onScroll();
    // Nothing to do: no write, no glide.
    glideWrites = scrollWrites;
    const count = glides.length;
    resize(); flush();
    assert.deepEqual([scrollWrites, glides.length], [glideWrites, count], "unchanged, nothing is written and nothing glides");
    // Growth above what's in view (an image getting its size in the turns just put in, opening a working session):
    // the end stays where it is at once, before it's drawn. A glide would draw the reply pushed down, then pull it up.
    // (A taller view, so the running turn shows above the end's room.)
    viewportHeight = 1000; resize(); flush(); glides.forEach((g) => g.anim.cancel()); scroller().props.onScroll();
    const still = glides.length;
    turnHeights.set("turn-40", 525); resize();
    assert.deepEqual([top, glides.length], [bottom(), still], "growth above the view isn't glided: it's at the end before it's drawn");
    flush();
    assert.equal(glides.length, still);
    // And when it comes in the same frame as the end growing: no glide either.
    turnHeights.set("turn-44", 1500);
    turnHeights.set("turn-40", 850);
    resize(); flush();
    assert.deepEqual([top, glides.length], [bottom(), still], "growth above seen with the end's lands at once");
    // Or a scroll event sees it first (our last write's, told in the next frame): it lands there, nothing glides after.
    turnHeights.set("turn-40", 1100); scroller().props.onScroll();
    assert.equal(top, bottom(), "a scroll event seeing growth above lands at the end");
    resize(); flush();
    assert.equal(glides.length, still, "and what it saw isn't taken for where things were: no glide after");
    // Growth in view still glides.
    turnHeights.set("turn-44", 1600); resize(); flush();
    assert.equal(glides.length, still + 2, "growth in view glides as before");
    glides.forEach((g) => g.anim.cancel());
    // Growth at the end, with what's watched still in the upper part of the view: no hit test each time.
    turnHeights.delete("turn-40"); turnHeights.set("turn-44", 300); resize(); flush(); scroller().props.onScroll();
    const looks = hitTests;
    for (const grown of [310, 320, 330]) { turnHeights.set("turn-44", grown); resize(); flush(); scroller().props.onScroll(); }
    assert.equal(hitTests, looks, "what's watched goes on being watched");
    glides.forEach((g) => g.anim.cancel());
    turnHeights.set("turn-44", 1460); viewportHeight = 500; resize(); flush(); scroller().props.onScroll();
    glides.forEach((g) => g.anim.cancel());
    assert.equal(top, bottom());
    // Scrolled away while a glide runs (Home, the scrollbar): the turn read there isn't gliding, so where it's
    // drawn is where it is, and when the glide ends nothing moves.
    turnHeights.set("turn-44", 1700); resize(); flush();
    assert.equal(glides.at(-1)!.anim.playState, "running");
    shiftNow = 100;
    scroller().props.onKeyDown({ key: "Home" });
    scroll(0);
    shiftNow = 0; glides.forEach((g) => g.anim.cancel());
    resize();
    assert.equal(top, 0, "a reading taken away from a running glide doesn't move when it ends");
    // And read within the glide's rows, its translate isn't taken for the reader's place.
    scroll(bottom()); resize(); flush(); scroller().props.onScroll();
    turnHeights.set("turn-44", 1800); resize(); flush();
    shiftNow = 60;
    scroller().props.onWheel({ deltaY: -3, deltaX: 0 });
    scroll(bottom() - 300);
    const gliding = turn("turn-44").getBoundingClientRect().top;
    shiftNow = 0; glides.forEach((g) => g.anim.cancel());
    resize();
    assert.equal(turn("turn-44").getBoundingClientRect().top, gliding - 60, "a turn read mid-glide stays where it is once the glide ends");
    scroll(bottom()); scroller().props.onScroll();
    // The reader scrolling up, however little, unpins it at once; growth below then leaves them where they are.
    scroller().props.onWheel({ deltaY: -3, deltaX: 0 });
    assert.equal(button("jump"), undefined, "all the way down still (its scroll is yet to come), there's no Latest to jump to");
    const away = top;
    turnHeights.set("turn-44", 1600); resize(); flush();
    assert.equal(top, away, "growth doesn't pull an unpinned reader down");
    turnHeights.set("turn-44", 2000); resize(); flush();
    assert.equal(top, away);
    assert.ok(button("jump"), "a scroll up, however small, unpinned it: the end grew out of view, and Latest shows");
    // A scroll up by the scrollbar or keys (no wheel): unpinned too, even within the 64px of the end.
    scroll(bottom()); assert.equal(button("jump"), undefined, "back at the end, it follows again");
    scroll(bottom() - 20);
    assert.ok(button("jump"), "a scroll away from the end unpins it, however near");
    scroll(bottom() - 10);
    assert.equal(button("jump"), undefined, "moving back down near the end pins it again");
    // Content shrinking above (a fold) pulls the scroll position up without unpinning it.
    scroll(bottom());
    turnHeights.set("turn-44", 900);
    scroll(bottom());
    assert.equal(button("jump"), undefined, "a shrink at the end isn't the reader scrolling away");
    // WebKit, mid-update: the column shorter for a moment clamps the position up, then it grows back a little.
    // The scroll event comes with the new size: the layout's doing, not the reader's, so it stays pinned.
    turnHeights.set("turn-44", 880);
    scroll(bottom() - 40);
    assert.equal(button("jump"), undefined, "a scroll up that comes with a change of size keeps it pinned");
    resize(); flush();
    assert.equal(top, bottom(), "and the next frame puts it back at the end");
    scroller().props.onScroll();
    // WebKit, just after our write: the position put back where it was (clamped to the column's old size), at
    // the same size. Not the reader: it's written again at once, before it's drawn there.
    clock += 1000;
    const beforeGrowth = top;
    turnHeights.set("turn-44", 960); resize(); flush();
    assert.equal(top, bottom());
    const rewrites = scrollWrites;
    engineScroll(beforeGrowth);
    assert.equal(button("jump"), undefined, "an engine's undoing of our write keeps it pinned");
    assert.equal(top, bottom(), "and it's back at the end at once");
    assert.equal(scrollWrites, rewrites + 2, "with one write (besides the engine's own)");
    scroller().props.onScroll();
    // Just after the content changed, at the same size (a row replaced by one as tall): the layout's too.
    clock += 1000;
    mutate();
    engineScroll(bottom() - 61);
    assert.equal(button("jump"), undefined, "a scroll up just after the content changed keeps it pinned");
    assert.equal(top, bottom(), "and it's back at the end at once");
    scroller().props.onScroll();
    // The engine's come one or two at a time (WebKit at a turn's end: two, 50ms apart).
    clock += 50; mutate();
    engineScroll(bottom() - 61);
    assert.equal(button("jump"), undefined, "a second straight after is still the engine's");
    scroller().props.onScroll();
    // A third in a row is the reader dragging the scrollbar (were its pointer not seen).
    clock += 16; mutate();
    engineScroll(bottom() - 80);
    assert.ok(button("jump"), "a run of scrolls up is the reader's");
    scroll(bottom()); assert.equal(button("jump"), undefined);
    // The same move well after any write of ours is the reader's.
    scroll(bottom() - 30);
    assert.ok(button("jump"), "later, a scroll up at the same size is the reader's");
    scroll(bottom()); assert.equal(button("jump"), undefined);
    // But the reader dragging the scrollbar up while it grows: theirs, so it unpins.
    scroller().props.onPointerDown();
    turnHeights.set("turn-44", 920);
    scroll(bottom() - 200);
    assert.ok(button("jump"), "a scroll up with a pointer down unpins it, growing or not");
    pointerUp();
    scroll(bottom()); assert.equal(button("jump"), undefined);
    // Latest goes by what's in view (#348): all the way down there's nothing to jump to, whatever stopped the following.
    // A sideways swipe (a wide code block) with a hair of upward deltaY isn't a scroll up: it keeps following.
    scroller().props.onWheel({ deltaY: -0.5, deltaX: 30 });
    turnHeights.set("turn-44", 940); resize(); flush();
    assert.equal(top, bottom(), "a sideways swipe doesn't stop following the end");
    scroller().props.onScroll();
    // Stopped following with nothing scrolled (a key the page didn't scroll for): still all the way down, no Latest.
    scroller().props.onKeyDown({ key: "ArrowUp" });
    assert.equal(button("jump"), undefined, "no Latest while scrolled all the way down");
    // The reader pushing on down at the end, where nothing scrolls and no scroll event comes: it follows the end again.
    scroller().props.onWheel({ deltaY: 4, deltaX: 0 });
    turnHeights.set("turn-44", 980); resize(); flush();
    assert.equal(top, bottom(), "a wheel down at the end follows the end again");
    scroller().props.onScroll();
    // A work log opened and shut at the end (it stops following, so the open log isn't scrolled away): no Latest.
    workToggles.get("turn-44")!(turn("turn-44"), () => {});
    assert.equal(button("jump"), undefined, "a work log toggled at the end leaves no Latest there");
    // Then the end grows out of view below the reader (streaming, the dock growing, a resize): Latest shows.
    turnHeights.set("turn-44", 1100); resize(); flush();
    assert.ok(button("jump"), "the end out of view shows Latest");
    viewportHeight = 380; resize(scroller());
    assert.ok(button("jump"), "and still after a resize that leaves it out of view");
    scroll(bottom()); assert.equal(button("jump"), undefined);
    viewportHeight = 500; resize(scroller()); flush(); scroller().props.onScroll();
    // A move down inside a box in the conversation (a command's long output, read after following stopped) is the
    // box's while it can still go down: the conversation doesn't follow the end again, so what's read there stays put.
    scroller().props.onKeyDown({ key: "ArrowUp" });
    const output = { tagName: "PRE", overflowY: "auto", scrollHeight: 600, clientHeight: 200, scrollTop: 0, parentElement: turn("turn-44") };
    scroller().props.onWheel({ deltaY: 4, deltaX: 0, target: output });
    const reading44 = top;
    turnHeights.set("turn-44", 1200); resize(); flush();
    assert.equal(top, reading44, "a wheel down taken by a box inside doesn't follow the end again");
    scroll(bottom()); scroller().props.onKeyDown({ key: "ArrowUp" });
    // Keys typed into a field in the conversation aren't the conversation's either.
    scroller().props.onKeyDown({ key: "ArrowDown", target: { tagName: "TEXTAREA", parentElement: turn("turn-44") } });
    turnHeights.set("turn-44", 1250); resize(); flush();
    assert.ok(top < bottom(), "an arrow key in a field doesn't follow the end again");
    // At the box's own end the move goes on to the conversation, which is at its end: it follows again.
    scroll(bottom()); scroller().props.onKeyDown({ key: "ArrowUp" });
    output.scrollTop = 400;
    scroller().props.onWheel({ deltaY: 4, deltaX: 0, target: output });
    turnHeights.set("turn-44", 1300); resize(); flush();
    assert.equal(top, bottom(), "a box at its end passes the move on: following the end again");
    scroller().props.onScroll();
    // The reader opening a row (a command's, a tool's) as it runs: it stays where it was clicked, nothing glides,
    // and the end isn't followed (they're reading it). Growth below then leaves it where it is.
    const toggle = turn("turn-44").children[0];
    toggle.props["aria-expanded"] = false;
    toggle.closest = (selector: string) => (selector.includes("aria-expanded") ? toggle : null);
    const click = { type: "click", target: toggle };
    const rowTop = toggle.getBoundingClientRect().top;
    const glidesThen = glides.length;
    scroller().listeners.click?.(click); // As the click starts (the capture phase).
    turnHeights.set("turn-44", 1400); // The row's own handler opened it.
    scroller().props.onClick?.(click); // And then it reaches the scroller.
    assert.equal(toggle.getBoundingClientRect().top, rowTop, "a row opened while it runs stays where it was clicked");
    assert.ok(button("jump"), "the end isn't followed while the reader reads what they opened");
    resize(); flush();
    assert.equal(glides.length, glidesThen, "opening a row doesn't glide");
    assert.equal(toggle.getBoundingClientRect().top, rowTop, "nor move it the frame after");
    turnHeights.set("turn-44", 1500); resize(); flush();
    assert.equal(toggle.getBoundingClientRect().top, rowTop, "growth below leaves the opened row where it is");
    // Enter on a button comes as a click: its keydown is let be. A row that's not a button (a command's) toggles on it.
    scroller().listeners.keydown?.({ type: "keydown", key: "Enter", target: { ...toggle, tagName: "BUTTON", closest: toggle.closest } });
    scroller().props.onKeyDown({ key: "Enter" });
    assert.equal(toggle.getBoundingClientRect().top, rowTop);
    scroll(bottom()); assert.equal(button("jump"), undefined);
    const glidesBefore = glides.length;
    reduced = true; turnHeights.set("turn-44", 1000); resize(); flush();
    assert.equal(top, bottom(), "reduced motion follows");
    assert.equal(glides.length, glidesBefore, "without a glide");
    reduced = false; live.view.turns[44]!.status = "done"; turnHeights.set("turn-44", 1100); resize();
    assert.equal(top, bottom(), "the end of a turn lands at once");
    assert.equal(glides.length, glidesBefore, "a turn's end (its work folding away) doesn't glide");
    // But the reply's last words, still coming out (lib/reveal.ts), glide in as the rest of it did.
    revealingNow = true; turnHeights.set("turn-44", 1160); resize(); flush();
    assert.equal(top, bottom(), "at the end");
    assert.deepEqual(glides.slice(glidesBefore).map((g) => g.from), [60, 60], "a reply still coming out glides to its end");
    revealingNow = false; glides.forEach((g) => g.anim.cancel());
    // The work folding into "Worked for" (TurnView's onFold): following the end, the answer stays put and what's above
    // it (the turns before, the turn's prompt) comes down by what folded away, gliding from where it was.
    viewportHeight = 1400; resize(); flush(); scroller().props.onScroll();
    const folded = turn("turn-44");
    const promptWas = folded.children[0].getBoundingClientRect().top;
    const beforeFold = glides.length;
    let ran = false;
    onFolds.get("turn-44")!(folded, () => { ran = true; turnHeights.set("turn-44", 760); });
    assert.ok(ran);
    assert.equal(top, bottom(), "at the end at once, the answer where it was");
    const foldMoves = glides.slice(beforeFold);
    // The room under the answer goes in the same move (the turn is done): all of it comes down, part by part.
    assert.deepEqual(foldMoves.map((g) => g.el), Array.from({ length: 9 }, (_, i) => turn(`turn-${36 + i}`).children[0]), "each part in sight, the turn's prompt included");
    assert.ok(foldMoves.every((g) => g.from === -400 && g.duration === 380), "each drawn 400px up, where it was, and settling down (Transcript.tsx SETTLE_MS)");
    assert.equal(folded.children[0].getBoundingClientRect().top - 400, promptWas, "the prompt drawn where it was");
    // The reader scrolls up while the fold runs (halfway: drawn 200px up), and it ends: what's read stays put.
    shiftNow = -200;
    scroller().props.onWheel({ deltaY: -100 });
    scroll(top - 300);
    const readMidFold = top;
    shiftNow = 0; glides.forEach((g) => g.anim.cancel());
    resize(); flush();
    assert.equal(top, readMidFold, "a reading taken mid-fold doesn't move when the fold ends");
    scroll(bottom()); scroller().props.onScroll();
    assert.equal(button("jump"), undefined, "following the end again");
    glides.forEach((g) => g.anim.cancel());
    // A fold bigger than the screen moves a screen; with reduced motion it just folds.
    turnHeights.set("turn-44", 3400); resize(); flush(); glides.forEach((g) => g.anim.cancel()); scroller().props.onScroll();
    const beforeBig = glides.length;
    onFolds.get("turn-44")!(folded, () => turnHeights.set("turn-44", 300));
    assert.ok(glides.length > beforeBig && glides.slice(beforeBig).every((g) => g.from === -1400), "no farther than a screen");
    glides.forEach((g) => g.anim.cancel());
    reduced = true;
    const beforeReduced = glides.length;
    onFolds.get("turn-44")!(folded, () => turnHeights.set("turn-44", 200));
    resize();
    assert.equal(top, bottom(), "folded at the end");
    assert.equal(glides.length, beforeReduced, "reduced motion: no glide");
    reduced = false;
    // A jump down ("Latest") near the end while a turn grows hands over to the glide: scrolling smoothly again on
    // each growth restarts the scroll every time, and never arrives while the reply streams.
    viewportHeight = 500; live.view.turns[44]!.status = "running"; turnHeights.set("turn-44", 1200); resize(); flush();
    scroller().props.onWheel({ deltaY: -100 }); scroll(bottom() - 1500);
    button("jump").props.onClick();
    scroll(bottom() - 120); // The jump, most of the way there.
    const beforeHandoff = glides.length;
    turnHeights.set("turn-44", 1240); resize(); flush();
    assert.equal(top, bottom(), "the rest of the way at once, in the next frame");
    assert.equal(glides.at(-1)?.from, 160, "drawn where it was, gliding the rest");
    assert.ok(glides.length > beforeHandoff);
    turnHeights.set("turn-44", 1280); resize(); flush();
    assert.equal(top, bottom(), "and growth after it glides as it does when following");
    glides.forEach((g) => g.anim.cancel()); live.view.turns[44]!.status = "done";
    turnHeights.clear(); dispose();
    // A row opened at the end while the view glides there ("Latest"): the press stops the glide first, and the reader
    // still opened it from the end, so the turn folds as it ends.
    live.view.turns[44]!.status = "running"; turnHeights.set("turn-44", 1200);
    dispose = mount(live); resize(); flush();
    scroller().props.onWheel({ deltaY: -100 }); scroll(bottom() - 1500);
    button("jump").props.onClick();
    scroll(bottom() - 120);
    const glidingRow = turn("turn-44").children[0];
    glidingRow.props["aria-expanded"] = false;
    glidingRow.closest = (selector: string) => (selector.includes("aria-expanded") ? glidingRow : null);
    scroller().props.onPointerDown({ target: glidingRow });
    scroller().listeners.click?.({ type: "click", target: glidingRow });
    turnHeights.set("turn-44", 2400);
    scroller().props.onClick?.({ type: "click", target: glidingRow });
    resize(); flush();
    assert.equal(keepOpen.get("turn-44")!(), false, "a row opened mid-glide to the end: the turn still folds as it ends");
    glides.forEach((g) => g.anim.cancel()); live.view.turns[44]!.status = "done";
    turnHeights.clear(); dispose();
    // A short conversation, all of it in view, still running: a row opened makes it overflow (the end isn't
    // followed while it's read); folded again, it all fits, and no scroll event can come to say the end is in
    // view. It follows the end again, as a scroll there would, and later growth is followed.
    viewportHeight = 2000;
    const short = { id: "short", view: { state: {}, turns: turns(2).map((t, i) => ({ ...t, status: i === 1 ? "running" : "done" })) } };
    dispose = mount(short);
    assert.equal(top, 0, "a short conversation fits");
    const fold = turn("turn-1").children[0];
    fold.props["aria-expanded"] = false;
    fold.closest = (selector: string) => (selector.includes("aria-expanded") ? fold : null);
    const press = (height: number) => {
        scroller().listeners.click?.({ type: "click", target: fold });
        turnHeights.set("turn-1", height);
        scroller().props.onClick?.({ type: "click", target: fold });
        resize(); flush();
    };
    press(1800);
    assert.ok(button("jump"), "opened past the view's end: not followed");
    assert.equal(keepOpen.get("turn-1")!(), false, "away only because a row opened at the end: the turn still folds as it ends");
    // The turn's end folding its work meanwhile: nothing of what's read moves, no fold glide.
    const readOpen = top, movesBefore = glides.length;
    onFolds.get("turn-1")!(turn("turn-1"), () => {});
    assert.deepEqual([top, glides.length], [readOpen, movesBefore], "a row the reader opened isn't moved by the fold");
    press(200);
    assert.equal(button("jump"), undefined, "folded back with the end in view: followed again");
    turnHeights.set("turn-1", 2400); resize(); flush();
    assert.equal(top, height(scroller()) - viewportHeight, "later growth is followed");
    // The same with no toggle of ours: the column shrinking (anything folding) until it all fits.
    scroll(0);
    scroller().props.onWheel({ deltaY: -3 });
    assert.ok(button("jump"));
    assert.equal(keepOpen.get("turn-1")!(), true, "read away from the end by the reader: the turn's work stays open as it ends");
    turnHeights.set("turn-1", 300); resize(); flush();
    assert.equal(button("jump"), undefined, "with nothing left to scroll, the end is followed");
    viewportHeight = 500;
    turnHeights.clear(); dispose();
    const running = { id: "background", view: { state: {}, turns: turns(45).map((t) => ({ ...t, status: "running" })) } };
    dispose = mount(running); scroll(0); dispose();
    running.view.turns.forEach((t) => { t.status = "done"; });
    restoredOpen = false; dispose = mount(running);
    assert.ok(restoredOpen, "work that completed while unmounted restores open for an off-bottom reader");
    for (const missingPart of [false, true]) {
        dispose();
        const promptSession = { id: `long-prompt-${missingPart}`, view: { state: {}, turns: turns(45) } };
        turnHeights.set("turn-5", 2000); // An expanded long prompt.
        dispose = mount(promptSession);
        scroll(1250); // Read deep inside turn 5, beyond its eventual clamped height.
        const firstVisible = () => all(root).find((n) => n.props["data-turn"] && (n as any).getBoundingClientRect().bottom > 0)?.props["data-turn"];
        assert.equal(firstVisible(), "turn-5");
        dispose(); dispose = mount(b);
        assert.equal(cache.get(promptSession.id)?.anchor?.part, "prompt");
        turnHeights.set("turn-5", 200); // UserPrompt reclamps on remount.
        omitPromptPart = missingPart; // Also cover fallback to a shortened turn.
        dispose(); dispose = mount(promptSession);
        assert.equal(firstVisible(), "turn-5", "a shortened anchor must not restore several turns past the prompt");
        resize(); scroller().props.onScroll();
        assert.equal(firstVisible(), "turn-5", "resize and scroll must not re-anchor on a later turn");
        dispose(); dispose = mount(b);
        assert.equal(cache.get(promptSession.id)?.anchor?.turnId, "turn-5", "the corrected anchor survives another switch");
        omitPromptPart = false;
        turnHeights.clear();
    }

    // A turn far from the view skips its layout (transcript.css): drawn once first, it's marked far when the
    // observer says so, and when it comes near again any difference in its size above the view is the scroll's.
    dispose();
    const [farTurns, setFarTurns] = solid.createSignal(turns(90));
    const long = { id: "far", view: { state: {}, get turns() { return farTurns(); } } };
    dispose = mount(long);
    const articles = () => all(root).filter((n) => n.tag === "article");
    const report = (ids: string[], near: boolean) => io.cb!(ids.map((id) => ({ target: turn(id), isIntersecting: near })));
    assert.equal(io.targets.size, 40, "each turn drawn is watched");
    assert.deepEqual(io.options, { root: scroller(), rootMargin: "100% 0px" }, "for whether it's within a screen of the view");
    scroll(0);
    button("earlier").props.onClick();
    assert.ok(io.targets.size < 80, "a page shown earlier goes in a few turns at a time, not in one frame");
    settle();
    assert.equal(io.targets.size, 80, "a page shown earlier is watched too");
    assert.ok(articles().every((n) => n.props[FAR] === undefined), "and drawn before any of it is skipped");
    // turn-50 is at the top of the view; turn-10 to turn-45 are more than a screen above it.
    // A turn still bringing something in (a "Worked for" fading in) when it's skipped: the browser would stop that where
    // it is, never to end, and the page pays for it on every frame. It's ended first; what goes on for good goes on.
    const ended: string[] = [];
    // The page's animations, asked for once for all of them (lib/entrances.ts): two in turn-12, one in a turn in view.
    const animation = (name: string, iterations: number, target: unknown) => ({ effect: { target, getComputedTiming: () => ({ iterations }) }, finish: () => ended.push(name) });
    const twelve = turn("turn-12") as any;
    twelve.contains ??= (t: unknown) => all(twelve).includes(t as never);
    const hadDocument = (globalThis as any).document;
    (globalThis as any).document = { getAnimations: () => [animation("fade", 1, twelve), animation("spin", Infinity, twelve), animation("in-view", 1, turn("turn-50"))] };
    try {
        report(Array.from({ length: 36 }, (_, i) => `turn-${10 + i}`), false);
    } finally {
        (globalThis as any).document = hadDocument;
    }
    assert.equal(articles().filter((n) => n.props[FAR] !== undefined).length, 36, "those far from the view are marked far");
    assert.deepEqual(ended, ["fade"], "a turn skipped from here ends what it was bringing in, and only that");
    // turn-45, skipped at 200px, is drawn at 320 when it comes near: what's in view doesn't move.
    skippedAt.set("turn-45", 200); turnHeights.set("turn-45", 320);
    const reading = turn("turn-50").getBoundingClientRect().top;
    report(["turn-45"], true);
    assert.equal(turn("turn-45").props[FAR], undefined, "one near again is drawn");
    assert.equal(turn("turn-50").getBoundingClientRect().top, reading, "a turn drawn above the view at another size doesn't move what's in view");
    // Below the view, it moves nothing in view: nothing is written.
    report(["turn-60"], false); skippedAt.set("turn-60", 200); turnHeights.set("turn-60", 320);
    const belowWrites = scrollWrites;
    report(["turn-60"], true);
    assert.equal(scrollWrites, belowWrites, "a turn drawn below the view at another size writes nothing");
    const removed = turn("turn-89");
    setFarTurns(farTurns().slice(0, 89));
    assert.ok(!io.targets.has(removed) && io.targets.has(turn("turn-9")), "a turn removed is no longer watched (and one paged in is)");
    // Out of reach (three screens) a while, a far turn keeps only its box, at the size it was drawn at; back within
    // reach, it's built again at once, its entrances already over.
    assert.equal(reach.targets.size, io.targets.size, "each turn drawn is watched for whether it's within reach too");
    assert.deepEqual(reach.options, { root: scroller(), rootMargin: "300% 0px" }, "within three screens of the view");
    const inReach = (ids: string[], near: boolean) => reach.cb!(ids.map((id) => ({ target: turn(id), isIntersecting: near })));
    inReach(["turn-10", "turn-11", "turn-50"], false);
    settle();
    assert.equal(goneOf.get("turn-10")!(), false, "not at once");
    for (let i = 0; i < 3; i++) settle();
    assert.deepEqual(["turn-10", "turn-11"].map((id) => goneOf.get(id)!()), [true, true], "a far turn out of reach a while keeps only its box");
    assert.equal(goneOf.get("turn-50")!(), false, "not one drawn now (not far)");
    inReach(["turn-10"], true);
    assert.equal(goneOf.get("turn-10")!(), false, "back within reach, it's built again at once");
    assert.equal(turn("turn-10").props[AGAIN], "", "with its entrances already over");
    // A jump or the scrollbar moves the view further in a frame than the observer reaches: those near it then are built
    // before it's drawn.
    const eleven = turn("turn-11");
    const elevenBox = eleven.getBoundingClientRect;
    eleven.getBoundingClientRect = () => ({ top: 10, bottom: 300, height: 290 });
    scroll(scroller().scrollTop - 1);
    assert.equal(goneOf.get("turn-11")!(), false, "one in view after a scroll is built in that frame");
    eleven.getBoundingClientRect = elevenBox;
    skippedAt.clear(); turnHeights.clear();
    dispose();
    assert.equal(io.targets.size, 0, "nor is any once the conversation is closed");
    const stray = create("article");
    io.cb!([{ target: stray, isIntersecting: false }]);
    assert.equal(stray.props[FAR], undefined, "and the observer's callback, which may outlive it, no longer reaches the conversation");

    // Read far up, then rewound (its turns replaced, fewer of them): the end of what's left is drawn, not held back as
    // the turns far below the place read were.
    {
        const [rewTurns, setRewTurns] = solid.createSignal(turns(400));
        const rewound = { id: "rewound", view: { state: {}, get turns() { return rewTurns(); } } };
        dispose(); dispose = mount(rewound);
        for (let i = 0; i < 9; i++) { scroll(0); button("earlier").props.onClick(); settle(); }
        assert.ok(turn("turn-0") && !turn("turn-120"), "read up, those far below held back");
        setRewTurns(turns(100));
        resets.get("rewound")?.();
        flush();
        assert.ok(turn("turn-99"), "rewound, the last turn left is drawn in the next frame");
        settle();
        assert.ok(turn("turn-99"));
        dispose();
    }

    // A long conversation, all shown: a scroll event measures a few turns to find where it's read (they're in order),
    // following the end it measures none, and an anchor is found by its id, not by searching the column.
    const [manyTurns] = solid.createSignal(turns(400));
    const many = { id: "many", view: { state: {}, get turns() { return manyTurns(); } } };
    dispose = mount(many);
    turnRects = 0; scroller().props.onScroll();
    assert.equal(turnRects, 0, "following the end, a scroll measures no turn");
    scroll(0);
    for (let i = 0; i < 9; i++) { scroll(0); button("earlier").props.onClick(); settle(); }
    // Read up there, three pages are drawn: those far below are held back (Transcript.tsx DRAWN_MAX).
    assert.equal(articles().length, 120, "read 9 pages up: three pages drawn, not all 400");
    assert.ok(turn("turn-0") && !turn("turn-120"), "the first three pages");
    turnRects = 0; scroll(20000);
    assert.equal(turn("turn-100").getBoundingClientRect().top, 0, "read from turn-100");
    assert.ok(turnRects <= 12, `a scroll measures a few of the turns drawn, not each one before where it's read (${turnRects})`);
    turnSearches = 0; partShift += 12; resize(); partShift -= 12; resize();
    assert.equal(turnSearches, 0, "the anchor is found by its id");
    // Opened again, it shows the pages down from where it was read, not all it had shown...
    dispose(); dispose = mount(b);
    dispose(); dispose = mount(many);
    assert.ok(articles().length <= 120 && turn("turn-100") && !turn("turn-399"), `reopened, it shows the pages around where it was read, not down to the end (${articles().length})`);
    assert.equal(turn("turn-100").getBoundingClientRect().top, 0, "at the same place");
    // Opened again there, "Latest" before the turns below the place read are all in goes to the real end at once,
    // not through them a few at a time.
    dispose(); dispose = mount(b);
    dispose(); dispose = mount(many, false); flush();
    assert.equal(turn("turn-399"), undefined, "reopened mid-way, the turns far below go in after");
    scroller().props.onScroll();
    button("jump").props.onClick();
    assert.ok(turn("turn-399"), "Latest shows the last turn at once");
    settle(); scroller().props.onScroll();
    // ...and left at the end, only its last page.
    dispose(); dispose = mount(b);
    dispose(); dispose = mount(many);
    assert.equal(articles().length, 40, "reopened after being left at the end, it shows its last page");
    // Read all the way up, then back at the end: a while after, what's above its first page goes, from the page and from
    // what the window holds (forgetEarlier), not while a reply comes.
    for (let i = 0; i < 9; i++) { scroll(0); button("earlier").props.onClick(); settle(); }
    assert.equal(articles().length, 120);
    // Read down to the last drawn: the next page held below goes in, the place read staying where it is; further down,
    // a page above goes as one goes in below.
    const lastDrawn = () => Number(articles().at(-1)!.props["data-turn"].slice(5));
    const downToLast = () => { const s = scroller() as any; scroll(s.scrollHeight - s.clientHeight); settle(); };
    downToLast();
    assert.equal(lastDrawn(), 159, "a page more below");
    assert.ok(turn("turn-0"), "nothing above gone yet");
    downToLast();
    assert.equal(lastDrawn(), 199, "and another");
    assert.ok(!turn("turn-39") && turn("turn-40"), "a page above gone as it went in");
    assert.ok(articles().length <= 160, `no more than four pages drawn (${articles().length})`);
    for (let i = 0; i < 20 && lastDrawn() < 399; i++) downToLast();
    assert.equal(lastDrawn(), 399, "read down, the end comes");
    assert.equal(turn("turn-100"), undefined, "and what's far above goes");
    for (let i = 0; i < 12 && button("earlier"); i++) { scroll(0); button("earlier").props.onClick(); settle(); }
    forgets.length = 0;
    settle();
    assert.deepEqual(forgets, [], "read up there: kept");
    button("jump").props.onClick();
    settle(); scroller().props.onScroll(); settle();
    assert.deepEqual(forgets, [40], "back at the end a while: let go of, but for its first page");
    assert.equal(articles().length, 40);
    assert.ok(turn("turn-399"), "the end still there");
    // Find showing a turn far above what's drawn: a page around it, not every turn down to it; the rest after, a few a frame.
    setFindShown(true);
    findProps.show("turn-10");
    assert.ok(turn("turn-10"), "the turn found is drawn");
    assert.ok(articles().length <= 40, `a page around it, not all ${400 - 10} turns down to it (${articles().length})`);
    assert.equal(turn("turn-399"), undefined, "those far below go in after");
    for (let i = 0; i < 4; i++) settle();
    assert.ok(articles().length > 40, "and they do");
    // Each from a fresh session read 9 pages up (turn-0 to turn-119 drawn, those below held back).
    const readUp = (id: string) => {
        dispose();
        const h = { id, view: { state: {}, get turns() { return manyTurns(); } } };
        dispose = mount(h);
        for (let i = 0; i < 9; i++) { scroll(0); button("earlier").props.onClick(); settle(); }
        assert.equal(articles().length, 120);
        return h;
    };
    // Find showing a turn among those held: a page around it, and not the pages read up through put back above it.
    readUp("held-find");
    findProps.show("turn-300");
    settle(); settle();
    assert.ok(turn("turn-300"), "the turn found is drawn");
    assert.ok(articles().length <= 120, `a jump into the turns held below draws no more than three pages (${articles().length})`);
    assert.equal(turn("turn-100"), undefined, "the pages read up through aren't put back above it");
    for (let i = 0; i < 20 && lastDrawn() < 399; i++) downToLast();
    assert.equal(lastDrawn(), 399, "read down from it, the end comes");
    assert.ok(articles().length <= 160, `and no more than four pages are drawn (${articles().length})`);
    // Just below what's drawn: no more than a page goes in at once.
    readUp("held-near");
    findProps.show("turn-150");
    assert.ok(articles().length <= 120 + 41, `a turn just below what's drawn puts in no more than a page at once (${articles().length})`);
    settle();
    assert.ok(turn("turn-150"), "the turn found is drawn");
    // The place read stays where it is as the page below it goes in.
    readUp("held-read");
    { const s = scroller() as any; scroll(s.scrollHeight - s.clientHeight); }
    const readTurn = articles().at(-1)!.props["data-turn"], readTop = turn(readTurn).getBoundingClientRect().top;
    settle();
    assert.equal(turn(readTurn).getBoundingClientRect().top, readTop, "the turn read doesn't move as the page below it goes in");
    // End, or ⌘↓, goes to the end, as before turns were held below, not a page more each time.
    readUp("held-end");
    scroller().props.onKeyDown({ key: "End" });
    settle(); scroller().props.onScroll();
    assert.ok(turn("turn-399"), "End shows the last turn");
    assert.ok(articles().length <= 40, `and only the end's page (${articles().length})`);
    assert.equal(button("jump"), undefined, "following the end");
    // A click in the conversation focuses nothing: End comes to the page, and goes to the end the same.
    readUp("held-page-end");
    windowEvent("pointerdown", { target: turn("turn-60") });
    windowEvent("keydown", { key: "End", target: body });
    settle(); scroller().props.onScroll();
    assert.ok(turn("turn-399"), "End pressed with nothing focused shows the last turn");
    assert.ok(articles().length <= 40, `and only the end's page (${articles().length})`);
    // Not while it's parked under another conversation: that one is what End is for.
    readUp("held-parked");
    windowEvent("pointerdown", { target: turn("turn-60") });
    paneFocused = false;
    windowEvent("keydown", { key: "End", target: body });
    paneFocused = true;
    settle();
    assert.equal(lastDrawn(), 119, "a parked conversation stays where it was read");
    // Just after a jump near the end, with its last turns still going in: End goes to the end, not to what's drawn.
    readUp("held-late");
    findProps.show("turn-310");
    flush(); tasks.splice(0).forEach((fn) => fn());
    scroller().props.onKeyDown({ key: "End" });
    flush(); tasks.splice(0).forEach((fn) => fn());
    assert.ok(turn("turn-399"), "End while the end's turns are going in shows the last turn");
    // Find's next hit while the turns below the last are going in: a few go in each frame, not all of them at once.
    readUp("held-next");
    findProps.show("turn-150");
    for (let i = 0; i < 3; i++) { flush(); tasks.splice(0).forEach((fn) => fn()); }
    const drawnBefore = articles().length;
    findProps.show("turn-155");
    assert.ok(turn("turn-155"), "the next hit is drawn");
    assert.ok(articles().length - drawnBefore <= 4, `and no more than a few turns go in with it (${articles().length - drawnBefore})`);
    settle();
    assert.ok(articles().length <= 160, `nor more than four pages after (${articles().length})`);
    readUp("held-cmd-down");
    scroller().props.onKeyDown({ key: "ArrowDown", metaKey: true });
    settle();
    assert.ok(turn("turn-399"), "⌘↓ too");
    // The scrollbar dragged to the bottom, too; a drag of the conversation itself (a finger) only reads on.
    readUp("held-bar");
    scroller().props.onPointerDown({ target: scroller() });
    { const s = scroller() as any; scroll(s.scrollHeight - s.clientHeight); }
    pointerUp();
    settle(); scroller().props.onScroll();
    assert.ok(turn("turn-399"), "the scrollbar dragged to the bottom shows the last turn");
    readUp("held-drag");
    scroller().props.onPointerDown({ target: turn("turn-60") });
    { const s = scroller() as any; scroll(s.scrollHeight - s.clientHeight); }
    pointerUp();
    settle();
    assert.equal(lastDrawn(), 159, "the conversation dragged to the bottom reads on a page");
    // Reopened read up, then Latest: only the end's page goes in, not every page from the place read down to the end.
    const reopened = readUp("held-reopen");
    scroll(20000);
    dispose(); dispose = mount(b);
    dispose(); dispose = mount(reopened);
    settle(); settle();
    button("jump").props.onClick();
    assert.ok(turn("turn-399"), "Latest shows the last turn");
    assert.ok(articles().length <= 40 + 40, `Latest after a reopen puts in the end's page, not the turns down to it (${articles().length})`);
    settle(); scroller().props.onScroll();
    assert.ok(articles().length <= 40, `and only the end's page stays (${articles().length})`);
    setFindShown(false);
    dispose();

    // A conversation that fits (nothing to scroll): a wheel up there scrolls nothing, so it stops nothing, and the
    // reply growing past the view is followed.
    turnHeights.set("turn-0", 0);
    dispose = mount({ id: "fits", view: { state: {}, turns: [{ id: "turn-0", prompt: { text: "hi" }, status: "running" }] } });
    assert.equal(top, 0);
    scroller().props.onWheel({ deltaY: -3, deltaX: 0 });
    turnHeights.set("turn-0", 900); resize(); flush();
    assert.equal(top, height(scroller()) - viewportHeight, "a wheel up where nothing scrolls doesn't stop following");
    assert.equal(button("jump"), undefined);
    turnHeights.clear(); dispose();

    // The composer dock's height (SessionView's dock prop) is set on each box that keeps room for it, and find
    // keeps a match above it: --dock-h isn't inherited, and WebKit keeps an inherited one stale.
    dispose();
    const [dockH, setDockH] = solid.createSignal<number | undefined>(244);
    top = 0; root = node("root");
    dispose = renderer.render(() => Transcript({ handle: a, get dock() { return dockH(); } }), root); flush();
    scroll(0); setFindShown(true);
    const box = (cls: string) => all(root).find((n) => has(n, cls))!;
    const dockOf = (n: Node) => n.props.style?.["--dock-h"];
    const fade = box("transcript-fade");
    assert.equal((fade as any).previousElementSibling, scroller(), "the fade rises with the scroller's jump-shown class");
    assert.equal(dockOf(fade), "244px");
    assert.equal(dockOf(box("transcript-end")), "244px", "the transcript's end has the dock's height");
    assert.equal(dockOf(box("jump")), "244px", "the Latest pill has the dock's height");
    assert.equal(findProps?.dock(), 244, "find keeps a match above the dock");
    setDockH(300);
    assert.equal(dockOf(fade), "300px", "the fade follows the dock as it grows");
    assert.equal(dockOf(box("transcript-end")), "300px", "the end follows the dock as it grows");
    assert.equal(findProps.dock(), 300, "find follows the dock as it grows");
    setDockH(undefined);
    assert.equal(dockOf(fade), undefined, "unmeasured, the fade has the same initial height as the end");
    assert.equal(dockOf(box("transcript-end")), undefined, "unmeasured, the end has --dock-h's initial value");
    setFindShown(false);

    // The composer opening or closing its large size (Composer.tsx glideDock): following the end, the end stays just
    // above it, the rows in sight drawn from where they were and gliding with the composer's edge, in its time. Any
    // other change of the dock's height lands as before, without a glide.
    dispose();
    {
    const [dockG, setDockG] = solid.createSignal<number | undefined>(200);
    const short = { id: "dock-glide", view: { state: {}, turns: turns(3) } };
    top = 0; root = node("root");
    dispose = renderer.render(() => Transcript({ handle: short, get dock() { return dockG(); } }), root); flush();
    const end = () => (scroller() as any).scrollHeight - viewportHeight;
    assert.equal(top, end(), "following the end");
    let before = glides.length;
    dockGlide = true; setDockG(500);
    assert.equal(top, end(), "opened: still at the end, at once");
    let moved = glides.slice(before);
    assert.ok(moved.length > 0, "the rows in sight glide");
    assert.ok(moved.every((g) => g.from === 300 && g.duration === 240), "up from where they were, as far as the composer grew, in its time");
    assert.ok(!moved.some((g) => has(g.el, "transcript-col")), "not the whole column");
    moved.forEach((g) => g.anim.cancel());
    before = glides.length;
    dockGlide = true; setDockG(200);
    assert.equal(top, end(), "closed: still at the end");
    moved = glides.slice(before);
    assert.ok(moved.length > 0 && moved.every((g) => g.from === -300), "down from where they were");
    moved.forEach((g) => g.anim.cancel());
    before = glides.length;
    setDockG(222);
    resize();
    assert.equal(glides.length, before, "a line wrapping in the composer doesn't glide");
    assert.equal(top, end(), "it lands at the end at once");
    scroll(0);
    before = glides.length;
    dockGlide = true; setDockG(500);
    assert.equal(glides.length, before, "scrolled up, nothing moves");
    assert.equal(top, 0);
    }

    // While the panels slide open or shut (App.tsx), the conversation keeps one size, placed where it ends up and
    // drawn from where it was by a translate in step with the slide: laid out as the slide starts and as it ends,
    // and on the frames between only the compositor moves it. Its box sizes with properties that don't inherit.
    dispose(); dispose = mount(a);
    const hold = () => all(root).find((n) => has(n, "transcript-hold"))!;
    assert.equal(scroller().parent, hold(), "the scroller is in the box that holds its size");
    assert.equal(hold().props.style, undefined, "at rest the box fills the column");
    const slide = { effect: { getTiming: () => ({ duration: 160, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }) }, ready: Promise.resolve(), startTime: 1234 };
    // The inspector opening: 1092px of column to 732.
    setPanelHold({ column: { w: 732, h: 864 }, from: { w: 1092, h: 864 }, to: { w: 732, h: 864 }, sheetWidth: 1092, terminal: 0, slide });
    assert.deepEqual(hold().props.style, { width: "732px", height: "864px", top: "0px" }, "held at the width it ends at");
    assert.equal(slides.length, 1, "one move for the whole slide");
    assert.deepEqual({ from: slides[0]!.from, ...slides[0]!.options }, { from: "translate(180px, 0px)", duration: 160, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }, "drawn from the old column's centre, with the slide's timing");
    await Promise.resolve(); await Promise.resolve();
    assert.equal(slides[0]!.anim.startTime, 1234, "started with the slide");
    for (let i = 0; i < 10; i++) flush();
    assert.equal(slides.length, 1, "no layout or move of its own on the slide's frames");
    setPanelHold(undefined);
    assert.equal(hold().props.style, undefined, "back to filling the column as the slide ends");
    assert.equal(slides[0]!.anim.playState, "idle");
    button("jump")?.props.onClick(); flush();
    assert.equal(button("jump"), undefined, "following the end");
    // The terminal opening under a conversation following its end: as tall as it was, bottom on the column's new end,
    // drawn from the old end.
    setPanelHold({ column: { w: 1092, h: 864 }, from: { w: 1092, h: 864 }, to: { w: 1092, h: 604 }, sheetWidth: 1092, terminal: 260, slide: { ...slide } });
    assert.deepEqual(hold().props.style, { width: "1092px", height: "864px", top: "-260px" });
    assert.equal(slides.at(-1)!.from, "translate(0px, 260px)");
    // Scrolled up before the slide ends: the box goes back to the column's top, 260px down, and what's read stays put.
    scroller().props.onWheel({ deltaY: -100, deltaX: 0 }); scroll(5000); scroll(4900);
    assert.ok(button("jump"), "not following the end any more");
    setPanelHold(undefined);
    assert.equal(top, 4900 + 260, "scrolled by as much as the box moved");
    resize(scroller()); flush();
    assert.equal(top, 4900 + 260, "and the reading anchor, taken again, doesn't undo it");
    // The mirror: the terminal closing under a conversation read further up, then scrolled to the end mid-slide.
    // Held from the top, the box doesn't move as the hold ends: nothing to make up for, and it follows the end.
    setPanelHold({ column: { w: 1092, h: 864 }, from: { w: 1092, h: 604 }, to: { w: 1092, h: 864 }, sheetWidth: 1092, terminal: 260, slide: { ...slide } });
    assert.equal(hold().props.style.top, "0px");
    scroll(1e9);
    assert.equal(button("jump"), undefined, "following the end again");
    const end = top;
    setPanelHold(undefined); resize(scroller()); flush();
    assert.equal(top, end, "still at the end");
    // Read further up, it stays where it is: from the top, nothing to move.
    scroll(1200); scroll(1100);
    assert.ok(button("jump"), "not following the end");
    setPanelHold({ column: { w: 1092, h: 864 }, from: { w: 1092, h: 864 }, to: { w: 1092, h: 604 }, sheetWidth: 1092, terminal: 260, slide: { ...slide } });
    assert.deepEqual(hold().props.style, { width: "1092px", height: "864px", top: "0px" });
    assert.equal(slides.length, 2, "nothing to move");
    setPanelHold(undefined);
} finally { dispose(); }


// A long reply/work log anchors the row being read, not just the enclosing block's top.
for (const mode of ["prose", "tool"] as const) {
    rowAnchors = mode; rowShift = 0;
    const handle = { id: `row-anchor-${mode}`, view: { state: {}, turns: turns(45) } };
    dispose = mount(handle);
    try {
        scroll(130);
        rowShift = 20; resize();
        assert.equal(top, 150, `${mode}: a reflow above the measured row preserves its viewport offset`);
    } finally { dispose(); }
    const anchor = cache.get(handle.id)!.anchor!;
    assert.equal(anchor.part, mode === "tool" ? "tool-1" : "reply");
    assert.equal(anchor.row, mode === "tool" ? undefined : 1);
    rowShift = 45;
    dispose = mount(handle);
    try {
        assert.equal(top, 175, `${mode}: reopening at a different row position restores the saved reading point`);
    } finally { dispose(); rowAnchors = undefined; rowShift = 0; }
}

// Opened again (a session the window let go of, or the server did), its turns numbered anew: ids that went to notices
// and prompts in between live don't when it's read in again, so an id the window saved is another turn's now, or none.
// It opens on the turn read, found by its place in the session; where that's a turn the session didn't come with this
// time (new turns pushed it out), the turns back to it come first, in one request.
{
    /** A session's turns: each prompt's place in it, and when it started; live, a turn of notices only after `notice`. */
    const placed = (n: number, from: number, notice?: number) => {
        const out: any[] = [];
        let id = from;
        for (let i = 0; i < n; i++) {
            out.push({ id: `turn-${id++}`, prompt: { text: `prompt ${i}` }, pos: { seg: 0, index: 2 * i }, startedAt: 1000 + i, blocks: [] });
            if (i === notice) out.push({ id: `turn-${id++}`, startedAt: 1000 + i + 0.5, blocks: [{ t: "notice", id: `turn-${id++}` }] });
        }
        return out;
    };
    const prompt = (id: string) => (all(root).find((n) => n.props["data-turn"] === id) as any) && placedTurns().find((t) => t.id === id)?.prompt?.text;
    let placedTurns = () => [] as any[];

    // Pushed out: the turns back to it, then there.
    const live = placed(130, 0, 5);
    const read = live.find((t) => t.prompt?.text === "prompt 20")!;
    assert.equal(read.id, "turn-22");
    const [sent, setSent] = solid.createSignal(placed(130, 0).slice(30));
    const [earlier, setEarlier] = solid.createSignal(30);
    placedTurns = sent;
    const handle = { id: "paged", view: { state: {}, get turns() { return sent(); }, get earlier() { return earlier(); } } };
    cache.set(handle.id, keyed(live, { bottom: false, top: 0, anchor: { turnId: read.id, offset: -50 }, openWork: [read.id] }));
    let asked: TurnKey | undefined;
    let land: (() => void) | undefined;
    loadTo = (_h, key) => {
        asked = key;
        return new Promise((r) => (land = () => { setSent(placed(130, 0)); setEarlier(0); r(true); }));
    };
    dispose = mount(handle);
    try {
        assert.deepEqual(asked?.near, { seg: 0, index: 40 }, "the turns back to the place read are asked for");
        assert.equal(all(root).filter((n) => n.tag === "article").length, 0, "nothing shown further down meanwhile");
        land!();
        for (let i = 0; i < 5; i++) await Promise.resolve();
        settle();
        assert.equal(prompt("turn-20"), "prompt 20", "the turn read is there, under its id now");
        assert.equal(turn("turn-20").getBoundingClientRect().top, -50, "where it was read");
        assert.equal(workOpen.get("turn-20"), true, "its work log open, as it was");
        assert.equal(workOpen.get("turn-22"), false, "not the one that has its old id");
        // Find open, and a reconnect comes with fewer turns than it had: no turns are asked for. Those the window
        // hasn't are searched where they are (FindBar's `elsewhere`, session.find), and brought in as it steps to them.
        const more: unknown[] = [];
        loadMore = async (_h, how) => (more.push(how), true);
        setFindShown(true);
        assert.deepEqual(more, [], "all there: nothing to ask for");
        setEarlier(3);
        assert.deepEqual(more, [], "find asks for no turns: it counts those it hasn't where they are");
        assert.equal(findProps.earlier(), 3, "find knows how many it hasn't");
        setFindShown(false);
    } finally { dispose(); loadTo = () => undefined; loadMore = async () => false; }

    // Came with it, its old id now another turn's: on the turn read all the same, nothing asked for.
    const [all130, setAll130] = solid.createSignal(placed(130, 0));
    placedTurns = all130;
    const whole = { id: "renumbered", view: { state: {}, get turns() { return all130(); }, earlier: 0 } };
    cache.set(whole.id, keyed(live, { bottom: false, top: 0, anchor: { turnId: read.id, offset: -50 }, openWork: [] }));
    asked = undefined;
    loadTo = (_h, key) => ((asked = key), undefined);
    dispose = mount(whole);
    try {
        assert.equal(prompt("turn-22"), "prompt 22", "the turn read's old id is another turn's now");
        assert.equal(turn("turn-20").getBoundingClientRect().top, -50, "it opens on the turn read, not on the one that has its id");
    } finally { dispose(); loadTo = () => undefined; }

    // The turn read gone (the notices' turn, gone with the session read in anew): at the end, nothing more loaded.
    const notices = live.find((t) => !t.prompt)!;
    cache.set(whole.id, keyed(live, { bottom: false, top: 0, anchor: { turnId: notices.id, offset: -50 }, openWork: [] }));
    asked = undefined;
    loadTo = (_h, key) => ((asked = key), undefined);
    dispose = mount(whole);
    try {
        assert.equal(button("jump"), undefined, "it follows the end");
        assert.equal(top, height(scroller()) - viewportHeight, "at the end");
    } finally { dispose(); loadTo = () => undefined; }

    // Shown while its session comes again from the server, which read it in anew: the place read stays on its turn.
    setAll130(placed(130, 0, 120));
    dispose = mount(whole);
    try {
        const at = all130().find((t) => t.prompt?.text === "prompt 125")!;
        assert.equal(at.id, "turn-127");
        scroll(top + turn(at.id).getBoundingClientRect().top + 20);
        assert.equal(turn(at.id).getBoundingClientRect().top, -20);
        const after = renews.get(whole.id)!();
        setAll130(placed(130, 0));
        after?.();
        resize();
        settle();
        assert.equal(prompt("turn-125"), "prompt 125");
        assert.equal(turn("turn-125").getBoundingClientRect().top, -20, "the place read is on the same turn");
        // Again, the turn read gone: to the end.
        setAll130(placed(130, 0, 126));
        settle();
        assert.equal(all130().find((t) => t.id === "turn-127")?.prompt, undefined, "the notices' turn");
        scroll(top + turn("turn-127").getBoundingClientRect().top + 20);
        const gone = renews.get(whole.id)!();
        setAll130(placed(130, 0));
        gone?.();
        resize();
        settle();
        assert.equal(button("jump"), undefined, "it follows the end");
        assert.equal(top, height(scroller()) - viewportHeight, "at the end");
    } finally { dispose(); }
}

// Following a reply in room kept under it (lib/follow.ts): once words come steadily the reply writes into the room and
// nothing moves; the room used, one glide up and the room again; the words stopped, the room goes in a glide.
{
    viewportHeight = 500;
    const reply = { id: "room", view: { state: {}, turns: turns(45).map((t, i) => ({ ...t, status: i === 44 ? "running" : "done" })) } };
    dispose = mount(reply, true, TranscriptInRoom);
    try {
        const bottom = () => height(scroller()) - viewportHeight;
        const roomOf = () => parseFloat(button("transcript-room").props.style?.height ?? "0");
        const full = roomFor(viewportHeight, GLIDE_MAX);
        let h = 200;
        const grow = (by: number) => { h += by; turnHeights.set("turn-44", h); resize(); flush(); };
        // Words coming out (lib/reveal.ts revealing(), wordsFlowing(), the turn ending in its text), or stopped.
        const ends = (t: string) => { (reply.view.turns[44] as any).blocks = [{ t, id: t }]; };
        const words = (on: boolean) => { revealingNow = on; setFlowingNow(on); ends(on ? "text" : "tool"); };
        words(true);
        glides.forEach((g) => g.anim.cancel());
        // A reply's first words: no room yet; they glide in as any line.
        grow(24);
        assert.equal(roomOf(), 0, "no room for a reply's first words");
        assert.equal(top, bottom(), "the view goes to the end");
        assert.ok(glides.length > 0, "gliding there");
        glides.forEach((g) => g.anim.cancel());
        // Words coming steadily: room for what they write in a while (here more than a third of the view's worth).
        grow(full);
        assert.equal(roomOf(), full, "room under a reply writing steadily");
        assert.equal(top, bottom(), "and the view goes to the end");
        glides.forEach((g) => g.anim.cancel());
        scroller().props.onScroll();
        const writes = scrollWrites, glided = glides.length, at = top;
        for (let i = 0; i < 3; i++) grow(i === 2 ? 40 : 20);
        assert.deepEqual([scrollWrites, glides.length, top], [writes, glided, at], "lines written into the room move nothing");
        assert.equal(roomOf(), full - 80, "what's left of the room");
        // All but what's always kept used: the room again, and one glide up to the end.
        assert.ok(full - 80 >= ROOM_KEPT, "(still more than what's kept)");
        grow(full);
        assert.equal(roomOf(), full, "used, the room is made again");
        assert.equal(top, bottom(), "the view at the end");
        assert.ok(glides.length > glided, "gliding there");
        glides.forEach((g) => g.anim.cancel());
        scroller().props.onScroll();
        // The words stop for a tool: the room stays while the turn runs, and the tool's row lands in it (taken back, the
        // room would move the conversation down, and up again as the words go on). Nothing moves.
        words(false);
        let g0 = glides.length, t0 = top;
        const w0 = scrollWrites;
        grow(30);
        assert.deepEqual([roomOf(), top, glides.length, scrollWrites], [full - 30, t0, g0, w0], "a tool's row lands in the room, the conversation holding still");
        assert.equal(top, bottom(), "the end in view");
        // A sentence before the next tool: into the room as well.
        words(true);
        grow(24);
        assert.deepEqual([roomOf(), top, glides.length], [full - 54, t0, g0], "a sentence lands in the room too");
        // More than is left of it: what doesn't fit moves the conversation up, in a glide, and the room is made again.
        revealingNow = false; ends("tool");
        grow(full);
        assert.equal(roomOf(), full, "the room made again");
        assert.equal(top, bottom(), "the view at the end");
        assert.ok(top > t0 && glides.length > g0, "gliding up");
        glides.forEach((g) => g.anim.cancel());
        words(false);
        g0 = glides.length; t0 = top;
        grow(30);
        assert.deepEqual([roomOf(), top, glides.length], [full - 30, t0, g0], "the next tool's row in the room");
        // The words again, steadily: room again.
        words(true);
        grow(20); grow(full);
        assert.equal(roomOf(), full, "words again, room again");
        glides.forEach((g) => g.anim.cancel());
        scroller().props.onScroll();
        // A long reply taken back, to be written again (its connection dropped): the conversation comes back into view,
        // not a screen of empty room, whether words were still coming out or not.
        for (const still of [false, true]) {
            grow(3000);
            words(still);
            grow(-3000);
            assert.equal(roomOf() <= full, true, "no more room than a reply is ever given");
            assert.equal(top, bottom(), "the view at the end");
            words(true);
            grow(20); grow(full);
            assert.equal(roomOf(), full, "written again, room again");
        }
        glides.forEach((g) => g.anim.cancel());
        scroller().props.onScroll();
        // The reply ends: the room stays a moment, for its work to fold (which would take the room with it); what goes
        // from the end meanwhile is given to the room. Then the room goes, and all of it settles onto the end in one move.
        reply.view.turns[44]!.status = "done";
        words(false);
        const was = top;
        g0 = glides.length;
        grow(-20);
        assert.deepEqual([roomOf(), top, glides.length], [full + 20, was, g0], "kept a moment, with what went from the end");
        settle();
        assert.equal(roomOf(), 0, "a finished reply keeps no room under it");
        assert.equal(top, bottom(), "it rests on the end");
        assert.equal(top, was - (full + 20), "come down by what the room was");
        const moves = glides.slice(g0);
        assert.ok(moves.length > 0 && moves.every((g) => g.from === -(full + 20) && g.duration === 380), "each part in sight settling from where it was (Transcript.tsx SETTLE_MS)");
        // Its footer landing after: followed.
        grow(30);
        assert.equal(top, bottom(), "what lands at its end is followed");
        glides.forEach((g) => g.anim.cancel());
        // The room again with the next reply.
        reply.view.turns[44]!.status = "running";
        words(true);
        grow(30); grow(full);
        assert.equal(roomOf(), full, "the next reply makes room again");
        reply.view.turns[44]!.status = "done";
        words(false);
        // Read elsewhere, the room goes only where it can't be seen.
        scroll(0); resize(); flush();
        assert.equal(roomOf(), 0, "below the view, the room goes");
        assert.equal(top, 0, "and what's read doesn't move");
        settle();
        assert.equal(top, 0, "nor when the wait for the fold is over");
    } finally { dispose(); }
}
