// Getting macOS's grants for the helper (src/desktop/session.ts) with as little of the person as possible. The helper
// asks macOS, whose own dialog ("… would like to record this computer's screen") is what lists it in System Settings
// and opens the page: the card in the person's window says to use it, and never opens System Settings over it (the
// page would cover the dialog: measured on macOS 27.0, where a helper asked for from a covered dialog was never
// listed). Where macOS shows no dialog (it asks once for an app), the card opens the page itself. It then notices the
// switch and lets the action carry on. Checked only while a card waits: about once a second for Accessibility, which a
// running process sees change (with a freshly started helper every few seconds too, in case it doesn't), and every two
// seconds with a freshly started helper for Screen Recording, which macOS tells only a process that starts after it.

import { DesktopError, HELPER_IDENTITY, refuseRealInTests, TEST_HELPER_IDENTITY, type Grant } from "./helper";
import type { AccessInteraction, InteractionResponse } from "../server/protocol";
import { run } from "../simulator/simctl";

/** What a card shows (`page`: the link couldn't open System Settings there, so the page is named). */
export type AccessView = Omit<AccessInteraction, "kind" | "id" | "toolId">;

export type AccessAction = Extract<InteractionResponse, { kind: "access" }>["action"];

/** A card in the person's window, changed in place: what it shows, and what they do with it. */
export interface AccessCard {
    show(view: AccessView): void;
    /** The next button pressed: "close" once the card is closed or the turn stopped. */
    next(): Promise<AccessAction>;
    /** Takes the card away. */
    close(): void;
}

/**
 * A card over a window's own (the session's runtime puts it up and takes it down): presses queue until asked for, the
 * turn stopping or the card going from elsewhere counts as closed, and nothing is shown once it's over.
 */
export function windowCard(win: { show(view: AccessView, first: boolean): void; hide(): void }, signal: AbortSignal): { card: AccessCard; press(a: AccessAction): void } {
    const presses: AccessAction[] = [];
    let waiting: ((a: AccessAction) => void) | undefined;
    let shown = false;
    let over = false;
    const press = (a: AccessAction) => {
        if (over) return;
        const w = waiting;
        waiting = undefined;
        if (w) w(a);
        else presses.push(a);
    };
    const stop = () => press("close");
    signal.addEventListener("abort", stop, { once: true });
    const card: AccessCard = {
        show(view) {
            if (over) return;
            win.show(view, !shown);
            shown = true;
        },
        next: () => (presses.length ? Promise.resolve(presses.shift()!) : over ? Promise.resolve("close") : new Promise((resolve) => (waiting = resolve))),
        close() {
            if (over) return;
            press("close");
            over = true;
            signal.removeEventListener("abort", stop);
            if (shown) win.hide();
        },
    };
    return { card, press };
}

/** Where a session asks: its card (none where there's no window, the terminal's) and its turn's signal. */
export interface AccessAsker {
    card?: (signal: AbortSignal) => AccessCard;
    signal?: AbortSignal;
}

/** The page for each grant, as System Settings' link names it. */
export const SETTINGS_LINKS: Record<Grant, string> = {
    accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
};

/** Each card's question. */
export const ACCESS_TITLES: Record<Grant, string> = {
    accessibility: "Let Cavvy control apps on this Mac?",
    screen: "Let Cavvy take screenshots of apps?",
};

export const ACCESS_WAIT_MS = 5 * 60_000;

/** How the person's answer is waited for: tests make these instant. */
export interface AccessTiming {
    /** Between checks, for each grant. */
    everyMs: Record<Grant, number>;
    /** Accessibility: every this many checks, a freshly started helper is asked as well. */
    freshEvery: number;
    limitMs: number;
}

export const ACCESS_TIMING: AccessTiming = { everyMs: { accessibility: 1000, screen: 2000 }, freshEvery: 5, limitMs: ACCESS_WAIT_MS };

/** What getting a grant takes from the session: asking macOS, opening the page, and checking. */
export interface AccessDeps {
    /** Asks macOS for the grant. True when macOS put up its own dialog, which lists the helper and opens the page. */
    request(g: Grant): Promise<boolean>;
    /** Shows (or takes away) the helper's own note beside System Settings, saying which entry to turn on. */
    guide(on: boolean): Promise<void>;
    /** Whether macOS's dialog is still up. */
    dialogUp(): Promise<boolean>;
    /** Opens the page; false if it couldn't. */
    open(g: Grant): Promise<boolean>;
    /** Shows the helper in the Finder, to drag into the list when it isn't there; false if it couldn't. */
    reveal(): Promise<boolean>;
    /** Whether the helper has the grant: the running one, or (`fresh`) one started for the check. */
    check(g: Grant, fresh: boolean): Promise<boolean>;
    /** Takes the helper's grant out of macOS's list, so it can be given again: why not, if it couldn't. */
    reset(g: Grant): Promise<string | undefined>;
    timing?: AccessTiming;
}

/** Opens a System Settings page by its link. Never in tests (it would open System Settings on the Mac running them). */
export async function openSettingsPage(g: Grant): Promise<boolean> {
    refuseRealInTests("open System Settings");
    const r = await run(["/usr/bin/open", SETTINGS_LINKS[g]], { timeoutMs: 15_000 }).catch(() => undefined);
    return r?.code === 0;
}

/** The helper ids Reset access may ever name: the helper's own (and its test copy's). Never another app's. */
export const RESETTABLE_IDS: readonly string[] = [HELPER_IDENTITY.bundleId, TEST_HELPER_IDENTITY.bundleId];

/** tccutil's name for each grant. */
const TCC_SERVICES: Record<Grant, string> = { accessibility: "Accessibility", screen: "ScreenCapture" };

/** The command that takes the helper's grant out: only ever for one of its own ids, never for every app. */
export function resetCommand(g: Grant, bundleId: string): string[] {
    if (!RESETTABLE_IDS.includes(bundleId)) throw new DesktopError(`Not done: access is reset only for ${RESETTABLE_IDS.join(" or ")}.`);
    return ["/usr/bin/tccutil", "reset", TCC_SERVICES[g], bundleId];
}

/** Resets the helper's grant with tccutil. Never in tests (it would change the Mac's privacy settings). */
export async function resetGrant(g: Grant, bundleId: string): Promise<string | undefined> {
    const args = resetCommand(g, bundleId);
    refuseRealInTests("run tccutil");
    const r = await run(args, { timeoutMs: 15_000 }).catch((e: Error) => ({ code: 1, stdout: "", stderr: e.message }));
    return r.code === 0 ? undefined : (r.stderr || r.stdout).trim().split("\n")[0] || "tccutil failed";
}

/** How the grant was seen, for the log: by the running helper, or one started to check. */
export type Seen = "running" | "fresh";

/** Shows a file in the Finder. Never in tests. */
export async function revealInFinder(path: string): Promise<boolean> {
    refuseRealInTests("open the Finder");
    const r = await run(["/usr/bin/open", "-R", path], { timeoutMs: 15_000 }).catch(() => undefined);
    return r?.code === 0;
}

/**
 * Asks macOS, shows the card and waits for the grant: resolves once the helper has it (and how it was seen), or throws
 * what the agent is told when the person closed the card, the turn stopped, or nothing changed within the limit.
 * `stale`: an earlier build had the grant and this one hasn't, so macOS shows the switch on without counting it: the
 * entry is taken out first, and the grant asked for as the first time.
 */
export async function obtain(g: Grant, card: AccessCard, deps: AccessDeps, o: { name: string; page: string; line: () => string; stale?: boolean; signal?: AbortSignal }): Promise<Seen> {
    const timing = deps.timing ?? ACCESS_TIMING;
    const view: AccessView = { grant: g, title: ACCESS_TITLES[g], step: "waiting", name: o.name };
    try {
        if (o.stale) await deps.reset(g).catch(() => undefined);
        // System Settings covers the card once it's open: the helper says there which entry is its own.
        await deps.guide(true).catch(() => undefined);
        // macOS's own dialog lists the helper and opens the page: the page is opened here only where there's none.
        const dialog = await deps.request(g).catch(() => false);
        let shown: AccessView = dialog ? { ...view, step: "dialog" } : await paged(g, view, deps, o.page);
        for (;;) {
            card.show(shown);
            // The switch, or the person: whichever comes first.
            const pressed = card.next();
            // macOS's dialog answered or dismissed: the card stops pointing at it (Open Settings is there if it was dismissed).
            const gone = () => {
                if (shown.step !== "dialog") return;
                shown = { ...shown, step: "waiting" };
                card.show(shown);
            };
            const seen = await untilGranted(g, deps, timing, pressed, o.signal, () => (shown.step === "dialog" ? deps.dialogUp().then((up) => (up ? undefined : gone()), () => undefined) : undefined));
            if (seen === "timeout") throw new DesktopError(`The switch wasn't turned on in ${Math.round(timing.limitMs / 60_000)} minutes. ${o.line()}`, g);
            if (seen !== "pressed") return seen;
            const action = o.signal?.aborted ? "close" : await pressed;
            if (action === "open") shown = await paged(g, view, deps, o.page);
            else if (action === "reveal") shown = { ...shown, step: "waiting", revealed: await deps.reveal().catch(() => false) };
            else break;
        }
        // Closed by the person: asking again at once would only put the card back up.
        throw new DesktopError(o.signal?.aborted ? "Interrupted by user." : `The user closed the request without turning on ${o.name} (${o.page}). Say it's needed and stop there: try again only when they ask.`, o.signal?.aborted ? "cancelled" : g);
    } finally {
        card.close();
        void deps.guide(false).catch(() => undefined);
    }
}

/** The card once the page is open in System Settings (or named, where it couldn't be opened). */
async function paged(g: Grant, view: AccessView, deps: AccessDeps, page: string): Promise<AccessView> {
    const opened = await deps.open(g).catch(() => false);
    return { ...view, step: "waiting", ...(opened ? {} : { page }) };
}

/** Checks until the grant is there, the person presses something, the turn stops, or the limit passes. */
async function untilGranted(g: Grant, deps: AccessDeps, timing: AccessTiming, pressed: Promise<AccessAction>, signal?: AbortSignal, each?: () => Promise<void> | undefined): Promise<Seen | "pressed" | "timeout"> {
    let press = false;
    void pressed.then(() => (press = true));
    const end = Date.now() + timing.limitMs;
    for (let i = 1; ; i++) {
        const wait = new Promise<void>((resolve) => {
            const t = setTimeout(resolve, timing.everyMs[g]);
            void pressed.then(() => (clearTimeout(t), resolve()));
        });
        await wait;
        if (press || signal?.aborted) return "pressed";
        if (Date.now() >= end) return "timeout";
        // Screen Recording only shows in a process started after it; Accessibility, in the running one too.
        const fresh = g === "screen" || i % timing.freshEvery === 0;
        if (await deps.check(g, false).catch(() => false)) return "running";
        if (fresh && (await deps.check(g, true).catch(() => false))) return "fresh";
        await each?.();
        if (press) return "pressed";
    }
}
