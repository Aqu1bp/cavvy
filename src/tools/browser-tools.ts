// The browser tools: a headless Chrome the agent drives (src/browser), which the user can watch and use too in the
// GUI's Browser pane. Six tools, to keep their definitions short (every one goes to the model with every request):
// navigate, read (snapshot, screenshot, logs), act, evaluate. They share a session's tabs through ToolState.browser.

import { randomBytes } from "crypto";
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { paths } from "../config/paths";
import { browserSettings, type Settings } from "../config/settings";
import { cachedChrome } from "../browser/chrome";
import { desktopHost } from "../browser/host";
import { CdpError } from "../browser/cdp";
import { boxOf, boxOfSelector, click, hover, press, scroll, select, type as typeText, waitFor } from "../browser/interact";
import { formatLogs } from "../browser/logs";
import { BrowserError, MAX_SIDE, MIN_SIDE, type Page } from "../browser/page";
import { pageReport } from "../browser/report";
import { BrowserSession } from "../browser/session";
import { checkUrl, displayUrl } from "../browser/url-policy";
import { lent } from "./lent";
import type { ServerTool, ServerToolResult } from "../mcp/server";
import { PermissionChecker } from "../permissions/checker";
import { fitImage } from "../providers/images";
import type { ImagePart } from "../providers/types";
import { imageWidth, MAX_SHOWN_IMAGE } from "../util/files";
import { base64Size } from "../util/media";
import { redact } from "../util/redact";
import type { Tool, ToolContext, ToolResult } from "./types";

const TAB = { type: "integer", description: "Tab number from the tabs list; the current tab when left out" };

/** The names these tools have when Cavvy serves them to Claude Code and Codex (mcp__cavvy__browser_navigate). */
export const BROWSER_SERVER_TOOLS = ["browser_navigate", "browser_snapshot", "browser_act", "browser_screenshot", "browser_eval", "browser_logs"];

const ACTIONS = ["click", "double_click", "hover", "type", "press", "select", "scroll", "wait", "dialog"] as const;
const NAVIGATIONS = ["goto", "back", "forward", "reload", "new_tab", "close_tab", "switch_tab", "list_tabs", "resize"] as const;
/** Actions that send the page no input: they leave who drives the tab as it is. */
const OBSERVING = new Set<string>(["wait"]);

function browserOf(ctx: ToolContext): BrowserSession {
    if (ctx.state.browser) return ctx.state.browser;
    const checker = new PermissionChecker(() => ctx.settings, ctx.state.projectRoot);
    return (ctx.state.browser = new BrowserSession({ root: ctx.state.projectRoot, settings: () => ctx.settings, refuse: (url, approved) => checker.urlRefusal(url, approved) }));
}

/** A failed browser call as the result the agent reads. */
function failure(e: unknown, ctx: ToolContext): ToolResult {
    if (ctx.signal.aborted) return { content: "Interrupted by user", isError: true };
    const message = e instanceof BrowserError || e instanceof CdpError ? e.message : `Browser error: ${(e as Error).message ?? String(e)}`;
    return { content: redact(message), isError: true };
}

/** The agent's call arrives: refused if it was cancelled. */
function arriving(ctx: ToolContext) {
    if (ctx.signal.aborted) throw new BrowserError("Interrupted by user.");
}

/** It comes to the front of the tab's queue: refused if cancelled meanwhile, and the agent drives the tab from here. */
function acting(b: BrowserSession, page: Page, ctx: ToolContext) {
    arriving(ctx);
    b.agentAct(page);
}

/** Runs a call on the session, turning what goes wrong into the result. */
async function guarded(ctx: ToolContext, fn: (b: BrowserSession) => Promise<ToolResult>): Promise<ToolResult> {
    const b = browserOf(ctx);
    try {
        if (ctx.signal.aborted) throw new BrowserError("Interrupted by user.");
        return await b.run(() => fn(b));
    } catch (e) {
        return failure(e, ctx);
    }
}

/** The URL to open, by the URL policy; the policy is also checked in validate, before anyone is asked. */
function addressOf(url: string, root: string, allowFile = true): string {
    const checked = checkUrl(url, root, { allowFile });
    if (!checked.ok) throw new BrowserError(checked.error);
    return checked.url;
}

/** Refuses non-opening calls when a lent browser on the Mac has no open tabs (e.g. after sitting idle). */
function requireLentTab(b: BrowserSession, ctx: ToolContext) {
    if (ctx.state.forAnother && b.tabCount === 0) throw new BrowserError("No page is open in the browser on your Mac. Call BrowserNavigate with a URL to open one.");
}

const short = (text: string, n = 60) => {
    const s = redact(text);
    return s.length > n ? `${s.slice(0, n)}…` : s;
};

/** What a BrowserAct call will do, in words: Click button "Save", Type "hello" into textbox "Name". */
function actSummary(i: { action: string; key?: string; text?: string; value?: string; selector?: string; accept?: boolean; submit?: boolean }, el: string, quoted: (t: string | undefined) => string): string {
    const on = el ? ` ${el}` : "";
    switch (i.action) {
        case "click":
            return `Click${on}`;
        case "double_click":
            return `Double-click${on}`;
        case "hover":
            return `Hover over${on || " the page"}`;
        case "type":
            return `Type ${quoted(i.text)}${el ? ` into ${el}` : ""}${i.submit ? " and press Enter" : ""}`;
        case "press":
            return `Press ${i.key ?? "a key"}`;
        case "select":
            return `Choose ${quoted(i.value)}${el ? ` in ${el}` : ""}`;
        case "scroll":
            return `Scroll${on || " the page"}`;
        case "wait":
            return i.text ? `Wait for ${quoted(i.text)}` : i.selector ? `Wait for ${i.selector}` : "Wait for the page";
        case "dialog":
            return i.accept ? "Accept the dialog" : "Dismiss the dialog";
        default:
            return `${i.action}${on}`;
    }
}

// ---------------------------------------------------------------------------

interface NavigateInput {
    url?: string;
    action?: (typeof NAVIGATIONS)[number];
    tab?: number;
    width?: number;
    height?: number;
}

export const BrowserNavigateTool: Tool<NavigateInput> = {
    name: "BrowserNavigate",
    category: "network",
    readOnly: false,
    description: `Opens pages in a headless Chrome that the user can watch (and use too) in Cavvy's Browser pane. Returns what the page shows as a text outline with refs like [e12] that BrowserAct takes. Use it to check web UI work: start the dev server first (Bash with run_in_background, wait until it answers), then open http://localhost:PORT.

action: goto (default; needs url), back, forward, reload, new_tab (url optional), switch_tab, close_tab, list_tabs, resize (width, height in CSS pixels). Tabs belong to this session and have numbers. Only http(s) pages, about:blank and files inside the project open; logins and cookies stay in the browser's own profile for the project.`,
    parameters: {
        type: "object",
        properties: {
            url: { type: "string", description: "Address to open, like http://localhost:3000/" },
            action: { type: "string", enum: [...NAVIGATIONS], description: "What to do (default goto)" },
            tab: TAB,
            width: { type: "integer", description: "resize: viewport width" },
            height: { type: "integer", description: "resize: viewport height" },
        },
    },
    title: (i) => (i.action && i.action !== "goto" ? `BrowserNavigate(${i.action}${i.tab !== undefined ? ` ${i.tab}` : ""}${i.url ? ` ${displayUrl(i.url)}` : ""})` : `BrowserNavigate(${displayUrl(i.url ?? "")})`),
    enabled: ({ settings }) => browserAvailable(settings),
    validate(input, ctx) {
        const action = input.action ?? "goto";
        if (!NAVIGATIONS.includes(action)) return `Unknown action "${String(action)}"`;
        if ((action === "goto" || action === "new_tab") && (input.url !== undefined || action === "goto")) {
            if (typeof input.url !== "string" || !input.url.trim()) return "goto needs a url";
            const checked = checkUrl(input.url, ctx.state.projectRoot, { allowFile: !ctx.state.forAnother });
            if (!checked.ok) return checked.error;
        }
        if ((action === "switch_tab" || action === "close_tab") && input.tab === undefined) return `${action} needs a tab number`;
        if (action === "resize") {
            for (const side of [input.width, input.height]) if (!Number.isInteger(side) || side! < MIN_SIDE || side! > MAX_SIDE) return `resize needs width and height between ${MIN_SIDE} and ${MAX_SIDE}`;
        }
        return undefined;
    },
    async preview(input) {
        return { summary: input.url ? `Open ${displayUrl(input.url)} in the browser` : `Browser: ${input.action ?? "goto"}` };
    },
    run: (input, ctx) =>
        guarded(ctx, async (b) => {
            const action = input.action ?? "goto";
            const url = input.url !== undefined ? addressOf(input.url, ctx.state.projectRoot, !ctx.state.forAnother) : undefined;
            if (action === "list_tabs") return { content: b.tabsText() };
            if (action === "switch_tab") {
                await b.switchTab(input.tab!);
                b.agentUsed();
                return { content: await pageReport(b, await b.page(input.tab)) };
            }
            if (action === "close_tab") {
                const page = await b.page(input.tab);
                acting(b, page, ctx);
                await b.closeTab(input.tab!);
                return { content: `Closed tab ${input.tab}.\n${b.tabsText()}` };
            }
            if (action !== "goto" && action !== "new_tab") requireLentTab(b, ctx);
            let page: Page;
            if (action === "new_tab") {
                page = await b.openTab("agent");
                if (!url) return { content: await pageReport(b, page) };
            } else page = await b.page(input.tab, { open: true });
            arriving(ctx);
            return page.exclusive(async () => {
                acting(b, page, ctx);
                let loaded = true;
                let done: string;
                switch (action) {
                    case "back":
                    case "forward":
                        loaded = await page.go(action === "back" ? -1 : 1, ctx.signal);
                        done = action === "back" ? "Went back." : "Went forward.";
                        break;
                    case "reload":
                        loaded = await page.reload(ctx.signal);
                        done = "Reloaded.";
                        break;
                    case "resize":
                        await page.setViewport({ width: input.width!, height: input.height!, scale: page.viewport.scale });
                        done = `Resized the viewport to ${input.width}×${input.height}.`;
                        break;
                    default:
                        loaded = await page.gotoApproved(url!, ctx.signal);
                        done = `Opened ${displayUrl(url!)}.`;
                }
                const note = loaded ? "" : " The page was still loading after 30 seconds; this is what it shows so far.";
                return { content: `${done}${note}\n\n${await pageReport(b, page)}`, display: { summary: displayUrl(page.address) } };
            });
        }),
};

// ---------------------------------------------------------------------------

export const BrowserSnapshotTool: Tool<{ tab?: number; screenshot?: boolean }> = {
    name: "BrowserSnapshot",
    category: "read",
    readOnly: true,
    description: `Reads the current page as a text outline: headings, text, links (with their targets) and form controls with roles, names, values and states, and a ref like [e12] on each element BrowserAct can act on. Refs stay valid until the page navigates; then take a new snapshot. Pass screenshot only when how the page looks matters: the outline is cheaper and exact.`,
    parameters: {
        type: "object",
        properties: { tab: TAB, screenshot: { type: "boolean", description: "Also return a screenshot of the viewport" } },
    },
    title: (i) => `BrowserSnapshot(${i.tab !== undefined ? `tab ${i.tab}` : "current tab"}${i.screenshot ? ", screenshot" : ""})`,
    enabled: ({ settings }) => browserAvailable(settings),
    run: (input, ctx) =>
        guarded(ctx, async (b) => {
            requireLentTab(b, ctx);
            const page = await b.page(input.tab);
            return page.exclusive(async () => {
                const content = await pageReport(b, page);
                if (!input.screenshot || page.crashed || page.dialog) return { content, display: { summary: displayUrl(page.address) } };
                const shot = await page.screenshot();
                return { content, images: [{ type: "image", mediaType: shot.mediaType, data: shot.data }], display: { summary: displayUrl(page.address) } };
            });
        }),
};

// ---------------------------------------------------------------------------

interface ActInput {
    action: (typeof ACTIONS)[number];
    tab?: number;
    ref?: string;
    x?: number;
    y?: number;
    text?: string;
    key?: string;
    modifiers?: string[];
    clear?: boolean;
    submit?: boolean;
    value?: string;
    deltaX?: number;
    deltaY?: number;
    accept?: boolean;
    selector?: string;
    timeoutMs?: number;
}

export const BrowserActTool: Tool<ActInput> = {
    name: "BrowserAct",
    category: "execute",
    // Scrolling is reading more of the page. Hovering runs the page's handlers, so it isn't (plan mode refuses it), but it goes unasked.
    readOnly: (i) => i.action === "wait" || i.action === "scroll",
    description: `Acts on the page as a person would, with real mouse and keyboard events. action:
- click, double_click, hover: at ref (from a snapshot; preferred) or at x and y in CSS pixels (from a screenshot).
- type: text into ref (or the focused field); clear replaces what's there; submit then presses Enter.
- press: key such as Enter, Tab, Escape, ArrowDown, PageDown, F5, or a combination like Control+A (more modifiers in modifiers).
- select: value is an option's value or label, in the <select> at ref.
- scroll: deltaY pixels (positive is down), the page or the element at ref/x,y.
- wait: for text, or a CSS selector, to appear (timeoutMs, default 10000); with neither, for the page to settle.
- dialog: accept (true/false) the confirm or prompt that's open; text answers a prompt.
Returns what changed on the page (or the new outline), including anything the user did in the tab since you last read it.`,
    parameters: {
        type: "object",
        properties: {
            action: { type: "string", enum: [...ACTIONS] },
            tab: TAB,
            ref: { type: "string", description: "An element's ref from a snapshot, like e12" },
            x: { type: "number", description: "Horizontal position in CSS pixels" },
            y: { type: "number", description: "Vertical position in CSS pixels" },
            text: { type: "string", description: "type: what to type; wait: text to wait for; dialog: a prompt's answer" },
            key: { type: "string", description: "press: the key" },
            modifiers: { type: "array", items: { type: "string", enum: ["Control", "Shift", "Alt", "Meta"] }, description: "press: modifier keys held" },
            clear: { type: "boolean", description: "type: replace the field's text" },
            submit: { type: "boolean", description: "type: press Enter afterwards" },
            value: { type: "string", description: "select: the option's value or label" },
            deltaX: { type: "number", description: "scroll: pixels to the right" },
            deltaY: { type: "number", description: "scroll: pixels down (negative: up)" },
            accept: { type: "boolean", description: "dialog: accept (true) or dismiss (false)" },
            selector: { type: "string", description: "wait: a CSS selector to wait for" },
            timeoutMs: { type: "integer", description: "wait: how long to wait (default 10000, at most 60000)" },
        },
        required: ["action"],
    },
    title: (i) => `BrowserAct(${i.action}${i.ref ? ` ${i.ref}` : typeof i.x === "number" && typeof i.y === "number" ? ` ${Math.round(i.x)},${Math.round(i.y)}` : ""}${i.key ? ` ${i.key}` : ""}${i.action === "wait" && (i.text ?? i.selector) ? ` ${short(i.text ?? i.selector ?? "", 30)}` : ""})`,
    enabled: ({ settings }) => browserAvailable(settings),
    validate(input) {
        if (!ACTIONS.includes(input.action)) return `Unknown action "${String(input.action)}"`;
        const at = input.ref !== undefined || (typeof input.x === "number" && typeof input.y === "number");
        switch (input.action) {
            case "click":
            case "double_click":
            case "hover":
                return at ? undefined : `${input.action} needs a ref, or both x and y`;
            case "type":
                return typeof input.text === "string" ? undefined : "type needs text";
            case "press":
                return typeof input.key === "string" && input.key ? undefined : "press needs a key";
            case "select":
                return input.ref !== undefined && typeof input.value === "string" ? undefined : "select needs a ref and a value";
            case "dialog":
                return typeof input.accept === "boolean" ? undefined : "dialog needs accept (true or false)";
            default:
                return undefined;
        }
    },
    async preview(input, ctx) {
        // The element as the last snapshot named it ("button "Save""), from a tab that's open; never starts a browser.
        const page = ctx?.state?.browser?.peek(input.tab);
        const found = input.ref ? page?.refs.resolve(input.ref) : undefined;
        // A page on the user's Mac: as the Mac's last outline named it.
        const shown = ctx?.state?.lentBrowser;
        const lentTab = input.tab ?? shown?.tab;
        const lent = !page && input.ref ? shown?.names?.get(`${lentTab}:${input.ref}`) : undefined;
        // The card names this tab's element: the call, once allowed, runs there, whatever's read meanwhile (lendableBrowser).
        if (lent && input.tab === undefined && lentTab !== undefined && ctx?.state) pinLent(ctx.state, lentPinKey(input as unknown as Record<string, unknown>, ctx.callId), lentTab);
        const el = found && "entry" in found ? `${found.entry.role}${found.entry.name ? ` ${JSON.stringify(short(found.entry.name, 60))}` : ""}` : lent ? lent : input.ref ? input.ref : typeof input.x === "number" ? `at ${Math.round(input.x)},${Math.round(input.y ?? 0)}` : "";
        const quoted = (t: string | undefined) => JSON.stringify(short(redact(t ?? ""), 80));
        const summary = actSummary(input, el, quoted);
        const url = page?.url ?? (ctx?.state?.lentBrowser?.active ? ctx.state.lentBrowser.lastUrl : undefined);
        return { summary, ...(url ? { body: displayUrl(url) } : {}) };
    },
    run: (input, ctx) =>
        guarded(ctx, async (b) => {
            requireLentTab(b, ctx);
            const page = await b.page(input.tab);
            if (!OBSERVING.has(input.action)) arriving(ctx);
            return page.exclusive(async () => {
                if (!OBSERVING.has(input.action)) acting(b, page, ctx);
                const target = { ref: input.ref, x: input.x, y: input.y };
                let done: string;
                switch (input.action) {
                    case "click":
                    case "double_click":
                        done = await click(page, target, { count: input.action === "double_click" ? 2 : 1 }, ctx.signal);
                        break;
                    case "hover":
                        done = await hover(page, target, ctx.signal);
                        break;
                    case "type":
                        done = await typeText(page, { ref: input.ref, text: input.text!, clear: input.clear, submit: input.submit }, ctx.signal);
                        break;
                    case "press":
                        done = await press(page, input.key!, input.modifiers ?? [], ctx.signal);
                        break;
                    case "select":
                        done = await select(page, input.ref!, input.value!, ctx.signal);
                        break;
                    case "scroll":
                        done = await scroll(page, target, { x: input.deltaX, y: input.deltaY }, ctx.signal);
                        break;
                    case "wait":
                        done = await waitFor(page, { text: input.text, selector: input.selector, timeoutMs: input.timeoutMs }, ctx.signal);
                        break;
                    case "dialog":
                        await page.answerDialog(input.accept!, input.text);
                        await page.settle(ctx.signal);
                        done = input.accept ? "Accepted the dialog." : "Dismissed the dialog.";
                        break;
                }
                return { content: `${done}\n\n${await pageReport(b, page, { diff: true })}`, display: { summary: done } };
            });
        }),
};

// ---------------------------------------------------------------------------

/** How long a saved screenshot is kept: a reply that shows one shows it while it's this recent. */
const SCREENSHOT_DAYS = 30;

/**
 * A screenshot as a file (in Cavvy's home), so the agent can show it in its reply: the transcript draws a local image
 * a reply links to, up to MAX_SHOWN_IMAGE (a bigger one, of a long and wide page, is saved as a copy that fits). Older
 * ones go as one is saved. Undefined when it can't be written; the agent still sees it.
 * Pixels finer than the page's (a Retina display's) are in its name, as `@2x`: the chat draws it at the page's size.
 */
export async function saveScreenshot(shot: ImagePart & { width: number }): Promise<string | undefined> {
    const image = base64Size(shot.data) > MAX_SHOWN_IMAGE ? await fitImage(shot) : shot;
    if (!image) return undefined;
    const dir = join(paths.home(), "screenshots");
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        pruneScreenshots(dir);
        const bytes = Buffer.from(image.data, "base64");
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const file = join(dir, `${stamp}-${randomBytes(4).toString("hex")}${densitySuffix(imageWidth(bytes), shot.width)}.${image.mediaType === "image/jpeg" ? "jpg" : image.mediaType.slice("image/".length)}`);
        writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
        return file;
    } catch {
        return undefined;
    }
}

/** `@2x` (or `@1.5x`) when an image `pixels` wide shows a page `css` wide; nothing at 1×, or when either isn't known. */
export function densitySuffix(pixels: number | undefined, css: number): string {
    if (!pixels || !(css > 0)) return "";
    const scale = Math.round((pixels / css) * 100) / 100;
    return scale > 1.05 ? `@${scale}x` : "";
}

/**
 * Removes screenshots older than SCREENSHOT_DAYS, each on its own: one already gone (another Cavvy sharing the home
 * removed it first), or that can't go, is passed over, and doesn't keep the rest, or the new one, from their turn.
 */
function pruneScreenshots(dir: string): void {
    const old = Date.now() - SCREENSHOT_DAYS * 86_400_000;
    let names: string[];
    try {
        names = readdirSync(dir);
    } catch {
        return;
    }
    for (const name of names) {
        try {
            const f = join(dir, name);
            if (lstatSync(f).mtimeMs < old) rmSync(f, { force: true });
        } catch {
            // gone already, or a folder
        }
    }
}

/**
 * A local image as markdown a reply can carry, whatever its path holds: as it is when it can be, else in angle brackets,
 * with what the chat's markdown would read otherwise escaped (\, < and > by a backslash, % as %25: the chat decodes it).
 */
export function imageMarkdown(file: string): string {
    if (!/[\s()<>\\%]/.test(file)) return `![what it shows](${file})`;
    return `![what it shows](<${file.replace(/%/g, "%25").replace(/[\\<>]/g, "\\$&")}>)`;
}

/** A whole window is drawn about half its size in the chat, too small to read a detail in. */
const SMALL_IN_CHAT = " The chat draws a whole window at about half size: to show the user a change, screenshot just it (ref or selector), which it draws sharp at its own size.";

export const BrowserScreenshotTool: Tool<{ tab?: number; fullPage?: boolean; ref?: string; selector?: string }> = {
    name: "BrowserScreenshot",
    category: "read",
    readOnly: true,
    description: `Takes a screenshot of the page: the viewport, the whole page (fullPage), or one element (ref from a snapshot, or a CSS selector). Use it when how the page looks matters (layout, colors, rendering, an image or chart); to read what's on it or to find elements, BrowserSnapshot is cheaper.`,
    parameters: {
        type: "object",
        properties: {
            tab: TAB,
            fullPage: { type: "boolean", description: "The whole page, not only what's in view" },
            ref: { type: "string", description: "Only this element" },
            selector: { type: "string", description: "Only the first element this CSS selector matches, for one without a ref" },
        },
    },
    title: (i) => `BrowserScreenshot(${i.ref ?? i.selector ?? (i.fullPage ? "full page" : "viewport")})`,
    enabled: ({ settings }) => browserAvailable(settings),
    validate: (input) => ([input.fullPage, input.ref, input.selector].filter(Boolean).length > 1 ? "Pass one of fullPage, ref or selector" : undefined),
    run: (input, ctx) =>
        guarded(ctx, async (b) => {
            requireLentTab(b, ctx);
            const page = await b.page(input.tab);
            // An element is scrolled into view first: that moves the page, which the user may be using.
            const element = Boolean(input.ref || input.selector);
            if (element) arriving(ctx);
            return page.exclusive(async () => {
                if (element) acting(b, page, ctx);
                const clip = input.ref ? await boxOf(page, input.ref, ctx.signal) : input.selector ? await boxOfSelector(page, input.selector, ctx.signal) : undefined;
                const shot = await page.screenshot({ fullPage: input.fullPage, clip });
                const what = input.ref ? `element ${input.ref}` : input.selector ? `${JSON.stringify(input.selector)}` : input.fullPage ? "the full page" : "the viewport";
                // Taken for a session on another machine: saved there (keptHereBrowser), not on the Mac as well.
                const file = ctx.state.forAnother ? undefined : await saveScreenshot(shot);
                const show = file ? ` Saved as ${file}: to show it to the user, put ${imageMarkdown(file)} in your last message.${element ? "" : SMALL_IN_CHAT}` : "";
                return { content: `Screenshot of ${what} of tab [${b.idOf(page)}] (${shot.width}×${shot.height} CSS pixels) at ${displayUrl(page.address)}.${show}`, images: [{ type: "image", mediaType: shot.mediaType, data: shot.data }], display: { summary: `${shot.width}×${shot.height}` } };
            });
        }),
};

// ---------------------------------------------------------------------------

export const BrowserEvalTool: Tool<{ expression: string; tab?: number }> = {
    name: "BrowserEval",
    category: "execute",
    readOnly: false,
    description: `Evaluates a JavaScript expression in the page and returns its value as JSON (a promise is awaited). For what the outline doesn't show: computed styles, storage, a count of elements, application state. To click or type, use BrowserAct. The result is capped.`,
    parameters: {
        type: "object",
        properties: {
            expression: { type: "string", description: "JavaScript to evaluate, e.g. document.querySelectorAll('li').length" },
            tab: TAB,
        },
        required: ["expression"],
    },
    title: (i) => `BrowserEval(${short(String(i.expression ?? "").replace(/\s+/g, " "), 60)})`,
    enabled: ({ settings }) => browserAvailable(settings),
    validate: (input) => (typeof input.expression === "string" && input.expression.trim() ? undefined : "expression is empty"),
    async preview(input) {
        return { summary: "Run JavaScript in the page", body: redact(input.expression).slice(0, 2000) };
    },
    run: (input, ctx) =>
        guarded(ctx, async (b) => {
            requireLentTab(b, ctx);
            const page = await b.page(input.tab);
            arriving(ctx);
            return page.exclusive(async () => {
                acting(b, page, ctx);
                return { content: await page.evaluate(input.expression, ctx.signal) };
            });
        }),
};

// ---------------------------------------------------------------------------

export const BrowserLogsTool: Tool<{ tab?: number; kind?: "console" | "network" | "all"; clear?: boolean }> = {
    name: "BrowserLogs",
    category: "read",
    readOnly: true,
    description: `The page's recent console messages (with uncaught exceptions, dialogs and blocked downloads) and network requests (method, URL, status, failures; no bodies). Look here when a page misbehaves: a failed request or a script error says why. clear empties them after reading.`,
    parameters: {
        type: "object",
        properties: {
            tab: TAB,
            kind: { type: "string", enum: ["console", "network", "all"], description: "Which log (default all)" },
            clear: { type: "boolean", description: "Empty the logs after reading" },
        },
    },
    title: (i) => `BrowserLogs(${i.kind ?? "all"})`,
    enabled: ({ settings }) => browserAvailable(settings),
    run: (input, ctx) =>
        guarded(ctx, async (b) => {
            requireLentTab(b, ctx);
            const page = await b.page(input.tab);
            const content = formatLogs(input.kind ?? "all", page.console, page.network);
            page.console.unseenErrors = 0;
            if (input.clear) {
                page.console.clear();
                page.network.clear();
            }
            return { content };
        }),
};

/** What each tool's permission prompt is headed with (the read-only ones never ask). */
export const BROWSER_TOOL_HEADINGS: Record<string, string> = {
    BrowserNavigate: "Open a page in the browser",
    BrowserAct: "Act on a page in the browser",
    BrowserEval: "Run JavaScript in a page",
};

/** Whether a session's browser calls should route to the user's Mac right now. */
export function browserLentFor(state: Pick<ToolContext["state"], "lends" | "browser">): boolean {
    return Boolean(state.lends && lent("browser") && !(state.browser && state.browser.tabCount > 0));
}

/** Extracts the current page's URL from a browser tool's report header (`Tab [1] ... http://... — loaded`), if present. */
function urlFromReport(text: string): string | undefined {
    const m = /^Tab \[\d+\](?: "(?:[^"\\]|\\.)*")? (https?:\/\/\S+) — /m.exec(text);
    return m?.[1];
}

/** Most element names kept from the Mac's reports for one session: an outline holds a few hundred at most. */
const MAX_LENT_NAMES = 2000;
/** The tools whose answer is the page's outline, or what changed in it (pageReport, diff.ts). */
const OUTLINING = new Set(["BrowserNavigate", "BrowserSnapshot", "BrowserAct"]);

/**
 * The elements an outline from the Mac names (`- button "Save" [e4]`, src/browser/ax.ts), kept by tab
 * (`<tab>:<ref>`): the page is there, so this server can't look a ref up when it asks about a click. A whole outline
 * replaces what its tab had (refs start again with a new page); what changed adds to it, and what's gone from the page
 * (the diff's last section) isn't read. Only whole outline lines count, not text a page shows that looks like one.
 */
export function keepLentNames(text: string, names = new Map<string, string>()): Map<string, string> {
    const tab = Number(/^Tab \[(\d+)\]/m.exec(text)?.[1]);
    if (!Number.isInteger(tab)) return names;
    const lines = text.split("\n");
    const diff = lines.some((l) => l.startsWith("Changed since the last snapshot"));
    if (!diff && lines.some((l) => /^\s*- \S/.test(l))) for (const key of [...names.keys()]) if (key.startsWith(`${tab}:`)) names.delete(key);
    for (const line of lines) {
        if (line === "Gone:") break;
        const m = /^(?:[+ ] )?\s*- ([a-zA-Z]+)(?: ("(?:[^"\\]|\\.)*"))? \[(e\d+)\](?: |$)/.exec(line);
        if (!m) continue;
        let name: string | undefined;
        try {
            name = m[2] ? (JSON.parse(m[2]) as string) : undefined;
        } catch {
            continue;
        }
        const key = `${tab}:${m[3]}`;
        names.delete(key);
        names.set(key, `${m[1]}${name ? ` ${JSON.stringify(short(name, 60))}` : ""}`);
    }
    // The oldest go first (a Map keeps the order things were set in).
    for (const key of names.keys()) {
        if (names.size <= MAX_LENT_NAMES) break;
        names.delete(key);
    }
    return names;
}

/** Most calls asked about and not run yet whose tab is kept (lentPins): one per approval card. */
const MAX_LENT_PINS = 50;

/**
 * A call as it's asked about and as it runs: its id, which both have (Agent: the card and the run of one call); without
 * one, what it asks for, whichever copy of its input each has.
 */
export function lentPinKey(input: Record<string, unknown>, callId?: string): string {
    if (callId) return `call:${callId}`;
    const { tab: _, ...rest } = input;
    return JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k]]));
}

function pinLent(state: ToolContext["state"], key: string, tab: number) {
    const pins = (state.lentPins ??= new Map());
    pins.delete(key);
    pins.set(key, tab);
    for (const k of pins.keys()) {
        if (pins.size <= MAX_LENT_PINS) break;
        pins.delete(k);
    }
}

/** Plain-words message when the browser on the Mac went away and nothing is open now. */
export function macBrowserGoneMessage(lastUrl?: string): string {
    const was = lastUrl ? ` (last address: ${displayUrl(lastUrl)})` : "";
    return `The browser on your Mac is gone and nothing is open now${was}. Call BrowserNavigate with a URL to open a page in this server's browser.`;
}

/** Saves a BrowserScreenshot image returned by the Mac on this server, so the chat here can show it. */
export async function keptHereBrowser(r: ToolResult, element = false): Promise<ToolResult> {
    const image = r.images?.[0];
    if (!image) return r;
    const said = r.content.replace(/ Saved as [^\n]*? in your last message\.(?: The chat draws a whole window[^\n]*)?/, "");
    const file = await saveScreenshot({ ...image, width: Number(/(\d+)×\d+/.exec(said)?.[1]) || 0 }).catch(() => undefined);
    return { ...r, content: file ? `${said} Saved as ${file}: to show it to the user, put ${imageMarkdown(file)} in your last message.${element ? "" : SMALL_IN_CHAT}` : said };
}

/**
 * On a server lent the user's Mac's browser (src/tools/lent.ts), routes calls to the Mac whenever the Mac lends the
 * browser and this session has no tab open in the server's own Chrome. Handles fallback if the Mac goes away.
 */
function lendableBrowser(tool: Tool<any>): Tool<any> {
    const { run, validate } = tool;
    return {
        ...tool,
        ...(validate
            ? {
                  validate(input: any, ctx: ToolContext) {
                      if (browserLentFor(ctx.state)) {
                          // Check URL policy with allowFile: false before asking permission or sending to the Mac.
                          if (tool.name === "BrowserNavigate") {
                              const action = input.action ?? "goto";
                              if (!NAVIGATIONS.includes(action)) return `Unknown action "${String(action)}"`;
                              if ((action === "goto" || action === "new_tab") && (input.url !== undefined || action === "goto")) {
                                  if (typeof input.url !== "string" || !input.url.trim()) return "goto needs a url";
                                  const checked = checkUrl(input.url, ctx.state.projectRoot, { allowFile: false });
                                  if (!checked.ok) return checked.error;
                              }
                              if ((action === "switch_tab" || action === "close_tab") && input.tab === undefined) return `${action} needs a tab number`;
                              if (action === "resize") {
                                  for (const side of [input.width, input.height]) if (!Number.isInteger(side) || side! < MIN_SIDE || side! > MAX_SIDE) return `resize needs width and height between ${MIN_SIDE} and ${MAX_SIDE}`;
                              }
                              return undefined;
                          }
                          return validate.call(tool, input, ctx);
                      }
                      return validate.call(tool, input, ctx);
                  },
              }
            : {}),
        async run(input: any, ctx: ToolContext) {
            if (browserLentFor(ctx.state)) {
                const there = ctx.state.lends!;
                ctx.state.lentBrowserLost = undefined;
                const hadActive = ctx.state.lentBrowser?.active === true;
                const prevUrl = ctx.state.lentBrowser?.lastUrl;
                const reqUrl = tool.name === "BrowserNavigate" && typeof input?.url === "string" && /^https?:/i.test(input.url.trim()) ? input.url.trim() : undefined;
                // A ref names an element of the outline the agent read last, which the approval card named it from: acted on
                // in that tab, not whichever is showing on the Mac now (the person may have switched).
                // The tab its approval card named, if one was shown; else the last outline's.
                const key = tool.name === "BrowserAct" && input?.ref !== undefined && input?.tab === undefined ? lentPinKey(input, ctx.callId) : undefined;
                const carded = key !== undefined ? ctx.state.lentPins?.get(key) : undefined;
                if (key !== undefined) ctx.state.lentPins?.delete(key);
                const tab = carded ?? (key !== undefined ? ctx.state.lentBrowser?.tab : undefined);
                const pinned = tab !== undefined ? { ...input, tab } : input;
                let r = await there.call(tool.name, pinned as Record<string, unknown>, ctx.signal, ctx.lentAs);
                if (tool.name === "BrowserScreenshot") r = await keptHereBrowser(r, Boolean(input?.ref || input?.selector));
                if (!r.isError) {
                    if (tool.name === "BrowserNavigate" && input?.action === "close_tab" && r.content.includes("No tabs are open.")) {
                        ctx.state.lentBrowser = undefined;
                    } else {
                        const seen = urlFromReport(r.content) ?? reqUrl ?? prevUrl;
                        const kept = ctx.state.lentBrowser?.names;
                        // A page's outline (not a list of tabs): its tab is the one the agent reads refs from now.
                        const action = tool.name === "BrowserNavigate" ? (input?.action ?? "goto") : undefined;
                        const outlined = OUTLINING.has(tool.name) && action !== "list_tabs" && action !== "close_tab";
                        const names = outlined ? keepLentNames(r.content, kept) : kept;
                        const tab = outlined ? Number(/^Tab \[(\d+)\]/m.exec(r.content)?.[1]) : NaN;
                        // That tab closed, the one shown next is the Mac's to say: no card names an element until an outline does.
                        const keptTab = ctx.state.lentBrowser?.tab;
                        const lastTab = Number.isInteger(tab) ? tab : action === "close_tab" && input?.tab === keptTab ? undefined : keptTab;
                        ctx.state.lentBrowser = { active: true, ...(seen ? { lastUrl: seen } : {}), ...(names ? { names } : {}), ...(lastTab !== undefined ? { tab: lastTab } : {}) };
                    }
                } else if (!lent("browser") || r.content.startsWith("Your Mac's browser isn't available now")) {
                    // The Mac disconnected or stopped lending mid-call: mark lost so a subsequent non-navigate call
                    // won't silently open about:blank in the server's Chrome, and report the last address if known.
                    ctx.state.lentBrowser = undefined;
                    // Nothing of this session's was there: the Mac can't take it now, so it opens here, as when it isn't lent.
                    if (!hadActive && !prevUrl) return run.call(tool, input, ctx);
                    ctx.state.lentBrowserLost = reqUrl ?? prevUrl ?? "";
                    r = { ...r, content: macBrowserGoneMessage(reqUrl ?? prevUrl) };
                }
                return r;
            }
            // Mac is no longer lending, or session has local tabs. If pages were on the Mac when it went away:
            if (ctx.state.lentBrowser?.active || ctx.state.lentBrowserLost !== undefined) {
                const wasUnreported = ctx.state.lentBrowser?.active === true;
                const lastUrl = ctx.state.lentBrowser?.lastUrl ?? (ctx.state.lentBrowserLost || undefined);
                const action = tool.name === "BrowserNavigate" ? (input?.action ?? "goto") : undefined;
                const opensPage = tool.name === "BrowserNavigate" && (action === "goto" || action === "new_tab");
                if (!opensPage) {
                    ctx.state.lentBrowser = undefined;
                    ctx.state.lentBrowserLost = lastUrl ?? "";
                    return { content: macBrowserGoneMessage(lastUrl), isError: true };
                }
                // Next navigate opens in the server's own Chrome.
                ctx.state.lentBrowser = undefined;
                ctx.state.lentBrowserLost = undefined;
                const local = await run.call(tool, input, ctx);
                if (wasUnreported && !local.isError) {
                    const was = lastUrl ? ` (was at ${displayUrl(lastUrl)})` : "";
                    return { ...local, content: `The browser on your Mac went away${was}; opened in this server's browser instead.\n\n${local.content}` };
                }
                return local;
            }
            return run.call(tool, input, ctx);
        },
    };
}

/** The browser tools as they run where the browser is: what a machine that lends them runs (Engine.lend). */
export const OWN_BROWSER_TOOLS: Tool<any>[] = [BrowserNavigateTool, BrowserSnapshotTool, BrowserActTool, BrowserScreenshotTool, BrowserEvalTool, BrowserLogsTool];

export const BROWSER_TOOLS: Tool<any>[] = OWN_BROWSER_TOOLS.map(lendableBrowser);

/** Whether the tools are offered: the setting is on, and there is a browser to run (local, desktop host, or lent by the Mac). */
export function browserAvailable(settings: Settings): boolean {
    const s = browserSettings(settings);
    return s.enabled && (desktopHost() !== undefined || lent("browser") || cachedChrome(s.executable).ok);
}

/** Whether this Mac lends its desktop app browser to connected servers. */
export function browserToLend(settings: Settings): boolean {
    const s = browserSettings(settings);
    return s.enabled && s.lend && desktopHost() !== undefined;
}

const SERVED_NAMES: Record<string, Tool<any>> = Object.fromEntries(BROWSER_TOOLS.map((t, i) => [BROWSER_SERVER_TOOLS[i]!, t]));
const SERVED_TITLES = ["Open a page", "Read the page", "Act on the page", "Screenshot the page", "Run JavaScript in the page", "Read the page's logs"];

/**
 * The browser tools for Claude Code and Codex, which have no browser of their own here. `run` takes a call through
 * Cavvy's checks (rules, mode, hooks, the user), as the same tool called by a model Cavvy runs.
 */
export function browserServerTools(run: (tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal, callId?: string) => Promise<ServerToolResult>): ServerTool[] {
    return BROWSER_SERVER_TOOLS.map((name, i) => {
        const tool = SERVED_NAMES[name]!;
        const reads = tool.readOnly === true;
        return {
            name,
            title: SERVED_TITLES[i],
            description: tool.description,
            inputSchema: tool.parameters,
            annotations: { readOnlyHint: reads, destructiveHint: false, openWorldHint: !reads },
            // Codex sends its call's id: the permission prompt goes with that call.
            call: (args, { signal, meta }) => run(tool, args, signal, typeof meta.callId === "string" ? meta.callId : undefined),
        };
    });
}

/** The name a browser tool has when served (BrowserAct -> browser_act); undefined for any other tool. */
export function servedBrowserName(tool: string): string | undefined {
    return BROWSER_SERVER_TOOLS[BROWSER_TOOLS.findIndex((t) => t.name === tool)];
}

/** A call of a served browser tool (mcp__cavvy__browser_act) as the Cavvy tool it is (BrowserAct), for the transcript. */
export function nativeBrowserCall(tool: string, input: Record<string, unknown>): { name: string; input: Record<string, unknown> } | undefined {
    const native = SERVED_NAMES[tool];
    return native ? { name: native.name, input } : undefined;
}

/** Whether a call (by the name its backend gave it) is of a served browser tool, which Cavvy runs its own hooks for. */
export function servedBrowserTool(server: string | undefined, toolName: unknown): boolean {
    return Boolean(server) && typeof toolName === "string" && BROWSER_SERVER_TOOLS.some((t) => toolName === `mcp__${server}__${t}`);
}

export const BROWSER_INSTRUCTIONS = `# Browser (cavvy)

browser_navigate, browser_snapshot, browser_act, browser_screenshot, browser_eval and browser_logs drive a headless Chrome the user can watch in Cavvy's Browser pane. To check web UI work, start the dev server (in the background), open its address with browser_navigate, then read the page with browser_snapshot: its refs (e12) name elements for browser_act. Take a screenshot only when how the page looks matters. The user can use a tab too: when they have, the next result says so.

The user doesn't see your screenshots unless you show them. When how something looks is part of your answer (a UI change you made, options to choose between, a bug you found), show it: write ![what it shows](path) with the path the screenshot's result gives, and Cavvy draws the image in the chat. The chat draws a whole window small: to show a change clearly, screenshot just that part (ref or selector). Any local PNG, JPEG, GIF or WebP works the same way. Put images in your last message of the turn: what you write before further tool calls folds away under "Worked for".`;
