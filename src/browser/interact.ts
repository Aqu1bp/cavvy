// Acting on a page the way a person does: real mouse and key events at real coordinates, so what the page's own
// handlers see is what a click or a key press would send. Elements are named by ref (a snapshot's [e12]), and
// scrolled into view and located by their box before the mouse goes to them.

import type { BrowserInput } from "../server/protocol";
import { CdpError } from "./cdp";
import { MODIFIER_BITS, fromKeyboardEvent, parseKey, type KeyPress } from "./keys";
import { BrowserError, CHOICE_OBJECTS, MAX_LABEL, OPTION_LINE, raceAbort, type Page, type PendingChoice } from "./page";
import type { RefEntry } from "./refs";

export interface Point {
    x: number;
    y: number;
}

/** A target for a click or a scroll: an element by ref, or a spot on the page in CSS pixels. */
export interface Target {
    ref?: string;
    x?: number;
    y?: number;
}

const WAIT_MAX_MS = 60_000;
const WAIT_DEFAULT_MS = 10_000;
/** What a page gets to react to an input (start a request, a navigation) before the call waits for it to settle. */
const REACT_MS = 150;
const MAX_TEXT = 100_000;
/** How many times an element's place is looked at, waiting for it to hold still. */
const STILL_TRIES = 6;

const describe = (e: RefEntry, ref: string) => `${e.role}${e.name ? ` ${JSON.stringify(e.name)}` : ""} [${ref.trim().replace(/^\[|\]$/g, "")}]`;

/** What a failed command on an element means for the agent. */
function elementError(e: unknown, ref: string, entry: RefEntry): unknown {
    if (!(e instanceof CdpError)) return e;
    if (/Could not find node|No node with given id|Node with given id|does not belong|not found|detached/i.test(e.message)) return new BrowserError(`${describe(entry, ref)} is no longer on the page. Take a new snapshot (BrowserSnapshot).`);
    if (/box model|no layout|not visible|Could not compute/i.test(e.message)) return new BrowserError(`${describe(entry, ref)} isn't visible: it has no size on the page (hidden, collapsed or off-screen). Scroll or open what contains it, then take a new snapshot.`);
    if (/focus/i.test(e.message)) return new BrowserError(`${describe(entry, ref)} can't take focus.`);
    return e;
}

/** An element's backend node and its entry, or why the ref isn't usable. */
function entryOf(page: Page, ref: string): RefEntry {
    const found = page.refs.resolve(ref);
    if ("error" in found) throw new BrowserError(found.error);
    return found.entry;
}

/** Scrolls an element into view and says its box on the screen (CSS pixels of the viewport). */
export async function boxOf(page: Page, ref: string, signal?: AbortSignal): Promise<{ x: number; y: number; width: number; height: number }> {
    const entry = entryOf(page, ref);
    try {
        page.actable(signal);
        await page.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendNodeId });
        const { model } = await page.send<{ model: { border: number[] } }>("DOM.getBoxModel", { backendNodeId: entry.backendNodeId });
        const xs = [0, 2, 4, 6].map((i) => model.border[i]!);
        const ys = [1, 3, 5, 7].map((i) => model.border[i]!);
        const x = Math.max(Math.min(...xs), 0);
        const y = Math.max(Math.min(...ys), 0);
        return { x, y, width: Math.max(Math.max(...xs) - x, 1), height: Math.max(Math.max(...ys) - y, 1) };
    } catch (e) {
        throw elementError(e, ref, entry);
    }
}

/** The first element a CSS selector matches, scrolled into view, and its box on the screen (CSS pixels of the viewport). */
export async function boxOfSelector(page: Page, selector: string, signal?: AbortSignal): Promise<{ x: number; y: number; width: number; height: number }> {
    page.actable(signal);
    const expression = `(() => {
        let el;
        try { el = document.querySelector(${JSON.stringify(selector)}); } catch { return "invalid"; }
        if (!el) return "none";
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : "empty";
    })()`;
    const { result } = await page.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression, returnByValue: true });
    const v = result.value;
    if (v === "invalid") throw new BrowserError(`${JSON.stringify(selector)} isn't a valid CSS selector.`);
    if (v === "none") throw new BrowserError(`Nothing on the page matches ${JSON.stringify(selector)}.`);
    if (typeof v !== "object" || v === null) throw new BrowserError(`What ${JSON.stringify(selector)} matches isn't visible: it has no size on the page.`);
    const r = v as { x: number; y: number; width: number; height: number };
    const x = Math.max(r.x, 0);
    const y = Math.max(r.y, 0);
    return { x, y, width: Math.max(r.x + r.width - x, 1), height: Math.max(r.y + r.height - y, 1) };
}

/** Resolves after the page has drawn two frames (or a tenth of a second: a page that draws none, one that's hidden). */
const FRAMES = "new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); setTimeout(resolve, 100); })";

/**
 * Scrolls an element into view and says where its middle is. A page that is scrolling (a smooth scroll the wheel started)
 * or animating moves the element as it goes: the middle is taken once it is where it was a frame ago.
 */
async function locate(page: Page, ref: string, signal?: AbortSignal): Promise<{ point: Point; entry: RefEntry }> {
    const entry = entryOf(page, ref);
    try {
        let point: Point | undefined;
        for (let tries = 0; tries < STILL_TRIES; tries++) {
            page.actable(signal);
            await page.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendNodeId });
            const { model } = await page.send<{ model: { content: number[] } }>("DOM.getBoxModel", { backendNodeId: entry.backendNodeId });
            const q = model.content;
            const now = { x: (q[0]! + q[2]! + q[4]! + q[6]!) / 4, y: (q[1]! + q[3]! + q[5]! + q[7]!) / 4 };
            if (point && Math.abs(point.x - now.x) < 0.5 && Math.abs(point.y - now.y) < 0.5) return { point: now, entry };
            point = now;
            await page.send("Runtime.evaluate", { expression: FRAMES, awaitPromise: true });
        }
        return { point: point!, entry };
    } catch (e) {
        throw elementError(e, ref, entry);
    }
}

function clampPoint(page: Page, p: Point): Point {
    return { x: Math.min(Math.max(p.x, 0), page.viewport.width), y: Math.min(Math.max(p.y, 0), page.viewport.height) };
}

/** Where a target is: the element's middle, or the coordinates given. */
async function where(page: Page, t: Target, signal?: AbortSignal): Promise<{ point: Point; what: string }> {
    if (t.ref) {
        const { point, entry } = await locate(page, t.ref, signal);
        return { point, what: describe(entry, t.ref) };
    }
    if (typeof t.x !== "number" || typeof t.y !== "number") throw new BrowserError("Say where: a ref from a snapshot, or both x and y.");
    const point = clampPoint(page, { x: t.x, y: t.y });
    return { point, what: `(${Math.round(point.x)}, ${Math.round(point.y)})` };
}

type MouseButton = "left" | "middle" | "right";
const HELD = { left: 1, right: 2, middle: 4 } as const;

/** `agent`: the agent's input, which stops the moment the call is cancelled; without it, the person's. */
function mouse(page: Page, type: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel", p: Point, extra: Record<string, unknown> = {}, agent?: { signal?: AbortSignal }) {
    const params = { type, x: p.x, y: p.y, ...extra };
    return agent ? page.agentInput("Input.dispatchMouseEvent", params, agent.signal) : page.input("Input.dispatchMouseEvent", params);
}

/** After an input: gives the page a moment to react, then waits for what it started (a request, a navigation) to settle. */
async function afterInput(page: Page, signal?: AbortSignal) {
    const requests = page.network.started;
    await page.waitUntil(() => page.loading || page.network.started !== requests || page.dialog !== undefined, REACT_MS, signal);
    if (!page.dialog) await page.settle(signal);
}

export async function click(page: Page, t: Target, o: { count?: 1 | 2; button?: MouseButton } = {}, signal?: AbortSignal): Promise<string> {
    page.actable(signal);
    const { point, what } = await where(page, t, signal);
    const button = o.button ?? "left";
    const agent = { signal };
    await mouse(page, "mouseMoved", point, {}, agent);
    for (let n = 1; n <= (o.count ?? 1); n++) {
        await mouse(page, "mousePressed", point, { button, buttons: HELD[button], clickCount: n }, agent);
        await mouse(page, "mouseReleased", point, { button, buttons: 0, clickCount: n }, agent);
    }
    await afterInput(page, signal);
    return `${o.count === 2 ? "Double-clicked" : button === "right" ? "Right-clicked" : "Clicked"} ${what}`;
}

export async function hover(page: Page, t: Target, signal?: AbortSignal): Promise<string> {
    page.actable(signal);
    const { point, what } = await where(page, t, signal);
    await mouse(page, "mouseMoved", point, {}, { signal });
    await afterInput(page, signal);
    return `Hovered ${what}`;
}

/** Resolves once the page's scroll position has held for three frames (or after a second). */
const SCROLLED = `new Promise((resolve) => {
    let at = [scrollX, scrollY], still = 0;
    const end = performance.now() + 1000;
    const frame = () => {
        const now = [scrollX, scrollY];
        still = now[0] === at[0] && now[1] === at[1] ? still + 1 : 0;
        at = now;
        if (still >= 3 || performance.now() > end) resolve(true);
        else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    setTimeout(() => resolve(true), 1200);
})`;

export async function scroll(page: Page, t: Target, delta: { x?: number; y?: number }, signal?: AbortSignal): Promise<string> {
    page.actable(signal);
    const at = t.ref || typeof t.x === "number" ? await where(page, t, signal) : { point: { x: page.viewport.width / 2, y: page.viewport.height / 2 }, what: "the page" };
    const deltaX = delta.x ?? 0;
    const deltaY = delta.y ?? (delta.x === undefined ? 600 : 0);
    await mouse(page, "mouseWheel", at.point, { deltaX, deltaY }, { signal });
    // Smooth scrolling takes a few frames to arrive, and scrolling can load more (an endless list).
    await page.send("Runtime.evaluate", { expression: SCROLLED, awaitPromise: true });
    await afterInput(page, signal);
    const moved = [deltaY && `${Math.abs(deltaY)}px ${deltaY > 0 ? "down" : "up"}`, deltaX && `${Math.abs(deltaX)}px ${deltaX > 0 ? "right" : "left"}`].filter(Boolean);
    return `Scrolled ${at.what}${moved.length ? ` ${moved.join(", ")}` : ""}`;
}

// ---------------------------------------------------------------------------
// Keys and text

function keyParams(press: KeyPress, type: "down" | "up") {
    const text = type === "down" ? press.text : undefined;
    return {
        type: type === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown",
        modifiers: press.modifiers,
        key: press.key,
        code: press.code,
        windowsVirtualKeyCode: press.windowsVirtualKeyCode,
        nativeVirtualKeyCode: press.windowsVirtualKeyCode,
        ...(text ? { text, unmodifiedText: text } : {}),
        ...(type === "down" && press.commands ? { commands: press.commands } : {}),
    };
}

async function pressKey(page: Page, press: KeyPress, signal?: AbortSignal) {
    await page.agentInput("Input.dispatchKeyEvent", keyParams(press, "down"), signal);
    await page.agentInput("Input.dispatchKeyEvent", keyParams(press, "up"), signal);
}

export async function press(page: Page, key: string, modifiers: readonly string[] = [], signal?: AbortSignal): Promise<string> {
    page.actable(signal);
    const parsed = parseKey(key, modifiers);
    if (!parsed) throw new BrowserError(`"${key}" isn't a key I know. Use a name like Enter, Tab, Escape, ArrowDown, PageDown, F5, a single character, or a combination such as Control+A; modifiers can also go in modifiers (Control, Shift, Alt, Meta).`);
    await pressKey(page, parsed, signal);
    await afterInput(page, signal);
    const held = ["Control", "Alt", "Shift", "Meta"].filter((m) => parsed.modifiers & MODIFIER_BITS[m as keyof typeof MODIFIER_BITS]);
    return `Pressed ${[...held, parsed.key === " " ? "Space" : parsed.key].join("+")}`;
}

/** The handles to page objects an action holds are made in this group, and let go of together when it's done. */
const OBJECTS = "cavvy-act";
const releaseObjects = (page: Page) => page.send("Runtime.releaseObjectGroup", { objectGroup: OBJECTS }).catch(() => undefined);

/** Makes the element at hand the active one: by ref (focused, or clicked when it can't be), else whatever has focus now. */
async function focused(page: Page, ref: string | undefined, signal?: AbortSignal): Promise<{ objectId: string; what: string }> {
    if (ref) {
        const entry = entryOf(page, ref);
        try {
            page.actable(signal);
            await page.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendNodeId });
            page.actable(signal);
            await page.send("DOM.focus", { backendNodeId: entry.backendNodeId });
            const { object } = await page.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: entry.backendNodeId, objectGroup: OBJECTS });
            return { objectId: object.objectId, what: describe(entry, ref) };
        } catch (e) {
            throw elementError(e, ref, entry);
        }
    }
    const r = await page.send<{ result: { objectId?: string; subtype?: string } }>("Runtime.evaluate", { expression: "document.activeElement", objectGroup: OBJECTS });
    if (!r.result.objectId || r.result.subtype === "null") throw new BrowserError("Nothing is focused to type into: give the ref of a text field.");
    return { objectId: r.result.objectId, what: "the focused element" };
}

/** Empties a field the way the page sees it: its own value setter and an input event, so frameworks notice. */
const CLEAR = `function () {
    if (this.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(this);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand("delete");
        return true;
    }
    if (!("value" in this)) return false;
    const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(this), "value")?.set;
    if (set) set.call(this, ""); else this.value = "";
    this.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
}`;

export async function type(page: Page, o: { ref?: string; text: string; clear?: boolean; submit?: boolean }, signal?: AbortSignal): Promise<string> {
    page.actable(signal);
    if (o.text.length > MAX_TEXT) throw new BrowserError(`That text is ${o.text.length} characters; type at most ${MAX_TEXT} at a time.`);
    try {
        const target = await focused(page, o.ref, signal);
        if (o.clear) {
            page.actable(signal);
            const r = await page.send<{ result: { value?: boolean } }>("Runtime.callFunctionOn", { objectId: target.objectId, functionDeclaration: CLEAR, returnByValue: true });
            if (!r.result.value) throw new BrowserError(`${target.what} isn't something text can be cleared from.`);
        }
        if (o.text) await page.agentInput("Input.insertText", { text: o.text }, signal);
        if (o.submit) await pressKey(page, parseKey("Enter")!, signal);
        await afterInput(page, signal);
        return `${o.clear ? "Replaced the text of" : "Typed into"} ${target.what}${o.submit ? " and pressed Enter" : ""}`;
    } finally {
        await releaseObjects(page);
    }
}

/** Chooses an option of a <select> by its value or its label (exact first, then a case-insensitive match). */
const CHOOSE = `function (wanted) {
    if (this.tagName !== "SELECT") return { error: "not a select" };
    const options = [...this.options];
    const lower = String(wanted).trim().toLowerCase();
    const found = options.find((o) => o.value === wanted) ?? options.find((o) => o.label === wanted || o.textContent.trim() === wanted) ?? options.find((o) => o.label.toLowerCase() === lower || o.textContent.trim().toLowerCase() === lower);
    if (!found) return { error: "no option", options: options.map((o) => o.label || o.value).slice(0, 50) };
    if (found.disabled) return { error: "disabled", label: found.label };
    this.value = found.value;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return { label: found.label || found.value };
}`;

export async function select(page: Page, ref: string, value: string, signal?: AbortSignal): Promise<string> {
    page.actable(signal);
    const entry = entryOf(page, ref);
    try {
        let objectId: string;
        try {
            page.actable(signal);
            await page.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendNodeId });
            objectId = (await page.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: entry.backendNodeId, objectGroup: OBJECTS })).object.objectId;
        } catch (e) {
            throw elementError(e, ref, entry);
        }
        page.actable(signal);
        const r = await page.send<{ result: { value?: { error?: string; options?: string[]; label?: string } } }>("Runtime.callFunctionOn", { objectId, functionDeclaration: CHOOSE, arguments: [{ value }], returnByValue: true });
        const out = r.result.value ?? {};
        if (out.error === "not a select") throw new BrowserError(`${describe(entry, ref)} isn't a <select>. Click it instead.`);
        if (out.error === "no option") throw new BrowserError(`${describe(entry, ref)} has no option "${value}". Its options: ${(out.options ?? []).map((o) => JSON.stringify(o)).join(", ")}.`);
        if (out.error === "disabled") throw new BrowserError(`The option "${out.label}" is disabled.`);
        await afterInput(page, signal);
        return `Selected ${JSON.stringify(out.label)} in ${describe(entry, ref)}`;
    } finally {
        await releaseObjects(page);
    }
}

/** Resolves true once what's wanted is on the page; the page itself watches for it and gives up after `ms`. */
const WAIT_FOR = `(text, selector, ms) => new Promise((resolve) => {
    const found = () => selector ? document.querySelector(selector) !== null : (document.body?.innerText ?? "").includes(text);
    if (found()) return resolve(true);
    const timer = setTimeout(() => { observer.disconnect(); resolve(false); }, ms);
    const observer = new MutationObserver(() => {
        if (!found()) return;
        clearTimeout(timer);
        observer.disconnect();
        resolve(true);
    });
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
})`;

/** Waits for text or a selector to appear; with neither, for the page to settle (a navigation or request the last call started). */
export async function waitFor(page: Page, o: { text?: string; selector?: string; timeoutMs?: number }, signal?: AbortSignal): Promise<string> {
    page.ready();
    const ms = Math.min(Math.max(o.timeoutMs ?? WAIT_DEFAULT_MS, 100), WAIT_MAX_MS);
    if (o.text === undefined && o.selector === undefined) {
        await page.settle(signal, ms);
        return page.loading || page.inflight > 0 ? `The page was still busy after ${ms} ms.` : "The page has settled.";
    }
    const what = o.selector !== undefined ? `an element matching ${JSON.stringify(o.selector)}` : `the text ${JSON.stringify(o.text)}`;
    const deadline = Date.now() + ms;
    for (;;) {
        try {
            const r = await raceAbort(
                page.send<{ result: { value?: boolean }; exceptionDetails?: { exception?: { description?: string } } }>(
                    "Runtime.evaluate",
                    { expression: `(${WAIT_FOR})(${JSON.stringify(o.text ?? "")}, ${JSON.stringify(o.selector ?? "")}, ${Math.max(deadline - Date.now(), 0)})`, awaitPromise: true, returnByValue: true },
                    ms + 10_000,
                ),
                signal,
            );
            if (r.exceptionDetails) throw new BrowserError(`That selector isn't valid: ${(r.exceptionDetails.exception?.description ?? "").split("\n")[0]}`);
            return r.result.value ? `Found ${what}.` : `Timed out after ${ms} ms waiting for ${what}.`;
        } catch (e) {
            // A navigation ends the page the wait ran in: wait out the load and look again in the new one.
            if (!(e instanceof CdpError) || !/context|destroyed|navigat/i.test(e.message) || Date.now() >= deadline) throw e;
            await page.settle(signal, Math.max(deadline - Date.now(), 0));
        }
    }
}

// ---------------------------------------------------------------------------
// A person at the pane

const num = (v: unknown, lo: number, hi: number): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(v, lo), hi) : undefined);
const COORD = 100_000;
const BUTTONS = new Set(["left", "middle", "right"]);

/** What the pane sent, checked: undefined if it isn't an input. */
export function parseInput(raw: unknown): BrowserInput | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const e = raw as Record<string, unknown>;
    const modifiers = num(e.modifiers, 0, 15) ?? 0;
    switch (e.kind) {
        case "mouse": {
            const x = num(e.x, -COORD, COORD);
            const y = num(e.y, -COORD, COORD);
            if (x === undefined || y === undefined || (e.type !== "move" && e.type !== "down" && e.type !== "up")) return undefined;
            const button = typeof e.button === "string" && BUTTONS.has(e.button) ? (e.button as MouseButton) : undefined;
            return { kind: "mouse", type: e.type, x, y, ...(button ? { button } : {}), buttons: num(e.buttons, 0, 31) ?? 0, clickCount: num(e.clickCount, 0, 3) ?? 1, modifiers };
        }
        case "wheel": {
            const x = num(e.x, -COORD, COORD);
            const y = num(e.y, -COORD, COORD);
            const deltaX = num(e.deltaX, -COORD, COORD);
            const deltaY = num(e.deltaY, -COORD, COORD);
            return x === undefined || y === undefined || deltaX === undefined || deltaY === undefined ? undefined : { kind: "wheel", x, y, deltaX, deltaY, modifiers };
        }
        case "key":
            return (e.type === "down" || e.type === "up") && typeof e.key === "string" && e.key.length > 0 && e.key.length <= 32 && typeof e.code === "string" && e.code.length <= 32 ? { kind: "key", type: e.type, key: e.key, code: e.code, modifiers } : undefined;
        case "text":
            return typeof e.text === "string" && e.text.length > 0 && e.text.length <= MAX_TEXT ? { kind: "text", text: e.text } : undefined;
        default:
            return undefined;
    }
}

/** Whether an input is the person using the tab (the agent is told): moving the pointer over the pane isn't. */
export const usesTab = (e: BrowserInput) => e.kind === "mouse" ? e.type === "down" || (e.type === "move" && !!e.buttons) : e.kind === "key" ? e.type === "down" : true;

/** The most options of a dropdown that are listed, and how long the page has to say what's under a press. */
const MAX_OPTIONS = 500;
const DROPDOWN_MS = 300;
/** And to say what has the focus. */
const TYPING_MS = 1000;

/** The dropdown under a point, if any: a <select> that opens a list of its own (not a list box, not disabled). */
const DROPDOWN_AT = `(x, y) => {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
    }
    const s = el && el.closest ? el.closest("select") : null;
    return s && !s.disabled && !s.multiple && s.size <= 1 ? s : null;
}`;
/** What the pane lists for it: its name and its options. It takes the keyboard, as a clicked one does. */
const DROPDOWN = `function () {
    const line = ${OPTION_LINE};
    const off = (o) => o.disabled || (o.parentElement && o.parentElement.tagName === "OPTGROUP" && o.parentElement.disabled);
    this.focus();
    // Its label's own words (a label around it holds its options' too).
    const name = this.getAttribute("aria-label") || (this.labels && this.labels[0] && [...this.labels[0].childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ")) || this.name;
    return {
        label: String(name ?? "").replace(/\\s+/g, " ").trim().slice(0, ${MAX_LABEL}),
        options: [...this.options].slice(0, ${MAX_OPTIONS}).map((o) => ({ label: line(o), ...(off(o) ? { disabled: true } : {}) })),
        selected: this.selectedIndex,
    };
}`;
/**
 * A left press on a dropdown isn't sent to the page: the list Chrome would open takes no click that's sent to the
 * page. Its options go to the pane instead (Page.choice). Resolves true when the press was taken this way. A page
 * too busy to say what's under the press in time gets the press as it is.
 *
 * The page is asked in a world of its own, where nothing the page has redefined is in the way: what comes back is
 * as big as these functions make it, and no bigger. It's checked again here all the same.
 *
 * `meant` is the page the press was made on (Page.loaded): the page that came after it isn't asked, and what it
 * holds under the same point isn't listed.
 */
async function dropdown(page: Page, x: number, y: number, meant: number): Promise<boolean> {
    type Found = { result: { objectId?: string; subtype?: string } };
    const ask = async () => {
        // Chrome says the world as it's made (Page.choiceWorld). With none, the press is the page's as it is.
        if (!page.choiceWorld) await page.send("Page.createIsolatedWorld", { frameId: page.targetId, worldName: CHOICE_OBJECTS });
        if (!page.choiceWorld) return undefined;
        used = page.choiceWorld;
        return page.send<Found>("Runtime.evaluate", { expression: `(${DROPDOWN_AT})(${Number(x)}, ${Number(y)})`, uniqueContextId: used, objectGroup: CHOICE_OBJECTS });
    };
    let used: string | undefined;
    // A world that's gone while its page stays (the id names nothing): once more, in a new one.
    const asked = ask()
        .catch((e) => {
            if (!/context/i.test(String((e as Error)?.message))) throw e;
            if (page.choiceWorld === used) page.choiceWorld = undefined;
            return page.loaded === meant ? ask() : undefined;
        })
        .catch(() => undefined);
    let late = false;
    const found = await Promise.race([asked, new Promise<undefined>((r) => setTimeout(() => ((late = true), r(undefined)), DROPDOWN_MS))]);
    const object = found?.result.subtype === "node" ? found.result.objectId : undefined;
    const drop = (id: string) => void page.send("Runtime.releaseObject", { objectId: id }).catch(() => undefined);
    if (object && page.loaded !== meant) {
        drop(object);
        return false;
    }
    if (!object) {
        // Answered after the press went on without it: what it found isn't kept.
        if (late) void asked.then((r) => r?.result.objectId && drop(r.result.objectId));
        return false;
    }
    const r = await page.send<{ result: { value?: unknown } }>("Runtime.callFunctionOn", { objectId: object, functionDeclaration: DROPDOWN, returnByValue: true }).catch(() => undefined);
    const said = (r?.result.value ?? {}) as { label?: unknown; options?: unknown; selected?: unknown };
    const options = (Array.isArray(said.options) ? said.options.slice(0, MAX_OPTIONS) : []).map((o: { label?: unknown; disabled?: unknown }) => ({ label: String(o?.label ?? "").slice(0, MAX_LABEL), ...(o?.disabled === true ? { disabled: true } : {}) }));
    if (!options.length || page.loaded !== meant) {
        drop(object);
        return false;
    }
    const choice: Omit<PendingChoice, "id"> = { label: String(said.label ?? "").slice(0, MAX_LABEL), options, selected: Number.isInteger(said.selected) ? (said.selected as number) : -1 };
    page.setChoice(choice, object);
    return true;
}

/** What a phone's keyboard is for in the field that has the focus (undefined: it isn't one to type in), brought into view with `reveal`. */
const TYPING = `(reveal) => {
    let el = document.activeElement;
    for (let i = 0; el && i < 20; i++) {
        let inner;
        try { inner = el.shadowRoot ? el.shadowRoot.activeElement : el.contentDocument ? el.contentDocument.activeElement : null; } catch { inner = null; }
        if (!inner) break;
        el = inner;
    }
    if (!el || el.disabled || el.readOnly) return "";
    const type = el.localName === "input" ? el.type : el.localName === "textarea" || el.isContentEditable ? "text" : "";
    if (!["text", "search", "url", "email", "tel", "number", "password"].includes(type)) return "";
    if (reveal) {
        // The keyboard makes the page shorter, and the page hears of that after this.
        const show = () => el.scrollIntoView({ block: "nearest" });
        show();
        addEventListener("resize", show);
        setTimeout(() => removeEventListener("resize", show), 1500);
    }
    const mode = el.inputMode;
    return mode === "none" ? "" : ["numeric", "decimal", "tel", "email", "url", "search"].includes(mode) ? mode : type;
}`;
const KEYBOARDS = new Set(["text", "search", "url", "email", "tel", "number", "password", "numeric", "decimal"]);

/** Whether what was pressed left the page with a field to type in, and which kind: a phone opens its keyboard for it. */
export async function typingIn(page: Page, reveal: boolean): Promise<string | undefined> {
    await page.pressing;
    page.ready();
    const ask = async () => {
        if (!page.choiceWorld) await page.send("Page.createIsolatedWorld", { frameId: page.targetId, worldName: CHOICE_OBJECTS });
        if (!page.choiceWorld) return undefined;
        return page.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: `(${TYPING})(${reveal})`, uniqueContextId: page.choiceWorld, returnByValue: true });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const said = await Promise.race([ask().catch(() => undefined), new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), TYPING_MS)))]);
    clearTimeout(timer);
    const kind = said?.result.value;
    return typeof kind === "string" && KEYBOARDS.has(kind) ? kind : undefined;
}

/** Forwards what a person did in the pane to the page. */
export async function forward(page: Page, e: BrowserInput): Promise<void> {
    page.ready();
    // What follows a press reaches the page after it (a key typed into the field just clicked, the press's own
    // release, the next press): the press may still be finding out what's under it.
    const before = page.pressing;
    // And only the page it was meant for: what waited while a page hung isn't given to the page that came after it.
    const meant = page.loaded;
    const still = () => {
        if (page.loaded !== meant) return false;
        page.ready();
        return true;
    };
    if (before && !(e.kind === "mouse" && e.type === "down")) {
        await before;
        if (!still()) return;
    }
    switch (e.kind) {
        case "mouse": {
            const type = e.type === "move" ? "mouseMoved" : e.type === "down" ? "mousePressed" : "mouseReleased";
            const button = e.button ?? "left";
            const send = () => mouse(page, type, { x: e.x, y: e.y }, { button: e.type === "move" ? (e.buttons ? button : "none") : button, buttons: e.buttons ?? 0, clickCount: e.type === "move" ? 0 : (e.clickCount ?? 1), modifiers: e.modifiers ?? 0 });
            if (e.type === "down") {
                // A press anywhere closes the list the pane shows; one on a dropdown shows that one's.
                const press = (async () => {
                    if (before) {
                        await before;
                        if (!still()) return;
                    }
                    page.setChoice(undefined);
                    page.choicePress = button === "left" && (await dropdown(page, e.x, e.y, meant));
                    if (!page.choicePress && still()) await send();
                })();
                const pressing = press.catch(() => undefined).finally(() => page.pressing === pressing && (page.pressing = undefined));
                page.pressing = pressing;
                return press;
            }
            if (e.type === "up" && page.choicePress) {
                // The release of the press that opened the list: the page didn't get the press.
                page.choicePress = false;
                return;
            }
            await send();
            return;
        }
        case "wheel":
            await mouse(page, "mouseWheel", { x: e.x, y: e.y }, { deltaX: e.deltaX, deltaY: e.deltaY, modifiers: e.modifiers ?? 0 });
            return;
        case "key": {
            const press = fromKeyboardEvent({ key: e.key, code: e.code, modifiers: e.modifiers ?? 0 });
            if (press) await page.input("Input.dispatchKeyEvent", keyParams(press, e.type));
            return;
        }
        case "text":
            await page.input("Input.insertText", { text: e.text });
    }
}
