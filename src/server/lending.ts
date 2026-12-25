// Tools lent between the user's machines: on a server, who lends to it; on the user's own computer, the guest sessions a server's calls run in, how many it may make, and when they end.
import { fireHooks } from "../agent/hooks";
import type { LentSession } from "./protocol";
import { mkdirSync } from "fs";
import { cavvyHome } from "../config/paths";
import { join } from "path";
import { MAX_GUESTS } from "./guests";
import { isReadOnly } from "../tools/types";
import { getServer } from "../servers/store";
import type { LentCall, LentResult } from "../servers/watch";
import { simulatorsToLend, OWN_SIMULATOR_TOOLS } from "../tools/simulator-tools";
import { homedir } from "os";
import { loadSettings } from "../config/settings";
import { randomUUID } from "crypto";
import { macBrowserGoneMessage, browserToLend, OWN_BROWSER_TOOLS } from "../tools/browser-tools";
import { lendKind, setLent } from "../tools/lent";
import type { ToolResult } from "../tools/types";
import { Runtime, cleanTitle } from "./runtime";
import type { PermissionMode } from "../permissions/modes";
import type { Lendable } from "../tools/lent";
import type { EngineClient, EngineOptions } from "./engine";
import type { BrowserLoan } from "./browser-loan";
import type { NewSession } from "./new-session";
import type { Machines } from "./machines";

/** What it needs of the engine. */
export interface LendingHost {
    readonly browsers: Pick<BrowserLoan, "guestBrowsing" | "macBrowserLost" | "macBrowsing" | "sendBrowser">;
    readonly clients: Set<EngineClient>;
    createSession(cwd: string, opts?: NewSession): Promise<Runtime>;
    readonly machines: Pick<Machines, "oneWatching" | "serverLinks">;
    notifyTitle(rt: Runtime): string;
    readonly o: Pick<EngineOptions, "guestIdleMs">;
    readonly runtimes: Map<string, Runtime>;
    unload(rt: Runtime): Promise<void>;
    unloadIfUnused(id: string): unknown;
}

export class Lending {
    constructor(private readonly host: LendingHost) {}

    /** How long a guest session (and its lent browser pool) stays alive after its last use. */
    get guestIdleMs(): number {
        return this.host.o.guestIdleMs ?? GUEST_IDLE_MS;
    }

    /**
     * On a server: the connected machines that lend this one their tools (offers.set), the latest to say so last, and
     * the calls they're running. A call goes to the latest; when a machine leaves, the others still lend.
     */
    lenders = new Map<EngineClient, { kinds: Lendable[]; mode: PermissionMode }>();

    lentCalls = new Map<string, { client: EngineClient; kind: Lendable; rt: Runtime; done: (r: ToolResult) => void }>();

    /**
     * A session here calls a tool another of the user's machines lends (src/tools/lent.ts): sent to that machine,
     * which runs it through its own checks. Answers when it does, when the call is given up here, or when that
     * machine goes away.
     */
    borrow(rt: Runtime, tool: string, input: Record<string, unknown>, signal: AbortSignal, decided?: PermissionMode): Promise<ToolResult> {
        const kind = lendKind(tool);
        const [client, lender] = [...this.lenders].reverse().find(([, l]) => kind !== undefined && l.kinds.includes(kind)) ?? [];
        if (!client || !lender || !kind) {
            if (kind === "browser") return Promise.resolve({ content: macBrowserGoneMessage(rt.toolState.lentBrowser?.lastUrl), isError: true });
            return Promise.resolve({ content: "This runs on your Mac, and Cavvy there isn't connected to this machine right now. Ask the user to open Cavvy on their Mac, then try again.", isError: true });
        }
        // Decided while nothing was lent (the Mac's Cavvy away for a moment, back since): not under its mode, so not sent.
        if (!decided) return Promise.resolve({ content: "Your Mac's Cavvy connected to this machine only just now. Call it again.", isError: true });
        const callId = randomUUID();
        return new Promise((resolve) => {
            const done = (r: ToolResult) => {
                if (!this.lentCalls.delete(callId)) return;
                signal.removeEventListener("abort", stop);
                resolve(r);
            };
            const stop = () => {
                client.send({ type: "offers.cancel", callId });
                done({ content: "Interrupted by user", isError: true });
            };
            this.lentCalls.set(callId, { client, kind, rt, done });
            signal.addEventListener("abort", stop, { once: true });
            // With the mode it was decided under: the lender turns it away if its own has changed since.
            client.send({ type: "offers.call", callId, tool, input, mode: decided, session: { id: rt.id, title: this.host.notifyTitle(rt) } });
        });
    }

    /** A machine says what it lends now (nothing: it stopped, or left): its calls end when it lends nothing, and sessions learn what they have. */
    setLender(client: EngineClient, kinds: Lendable[], left = false, mode: PermissionMode = "default") {
        this.lenders.delete(client);
        if (kinds.length) this.lenders.set(client, { kinds, mode });
        // Only its leaving ends what it was asked: a machine that stops lending still answers the calls it has.
        if (left) this.endCalls(client);
        // Calls go to the latest lender for each kind (borrow): that lender's mode holds them.
        const modeByKind: Partial<Record<Lendable, PermissionMode>> = {};
        for (const l of this.lenders.values()) for (const k of l.kinds) modeByKind[k] = l.mode;
        setLent(new Set([...this.lenders.values()].flatMap((l) => l.kinds)), [...this.lenders.values()].at(-1)?.mode, modeByKind);
        // If this lender stopped lending the browser (or left), clear its onMac flags and notify subscribed viewers.
        if (left || !kinds.includes("browser")) {
            const had = this.host.browsers.macBrowsing.get(client);
            if (had) {
                this.host.browsers.macBrowsing.delete(client);
                for (const id of had) {
                    const rt = this.host.runtimes.get(id);
                    if (rt) {
                        // Its pages were there, whoever opened them: its agent's next call is told (browser-tools.ts).
                        rt.toolState.lentBrowser ??= { active: true };
                        this.host.browsers.sendBrowser(id, rt.browser.state());
                    }
                    // Let go of here meanwhile (nobody had it open): it's told when it's next opened (Runtime).
                    else this.host.browsers.macBrowserLost.add(id);
                }
            }
        }
    }

    /** A window went away: what it lent goes with it. */
    drop(client: EngineClient) {
        if (this.lenders.has(client) || [...this.lentCalls.values()].some((c) => c.client === client)) this.setLender(client, [], true);
    }

    /** This Cavvy is stopping, its sessions closed: nothing waits for a machine's answer, or to close a guest. */
    stop() {
        this.endCalls();
        for (const t of this.guestTimers.values()) clearTimeout(t);
        this.guestTimers.clear();
    }

    /** Ends the calls `client` was asked, or all of them, as a machine gone away does. */
    private endCalls(client?: EngineClient) {
        for (const c of [...this.lentCalls.values()]) {
            if (client && c.client !== client) continue;
            const content = c.kind === "browser" ? macBrowserGoneMessage(c.rt.toolState.lentBrowser?.lastUrl) : "Your Mac's Cavvy went away before it answered.";
            c.done({ content, isError: true });
        }
    }

    /** On the user's own machine: the local session each session on a server is lent tools through, by server and session. */
    guests = new Map<string, Promise<Runtime>>();

    /** When each server's sessions were last lent Simulator or Browser calls, and when one of them last had the user told it asks (LENT_PER_MINUTE). */
    lentAt = new Map<string, { read: number[]; act: number[]; browserRead: number[]; browserAct: number[]; told: number[]; summed?: number }>();

    /** A window is showing or using this guest session's browser: keep the session alive past GUEST_IDLE_MS. */
    guestTouched(rt: Runtime) {
        if (!rt.guest || this.host.runtimes.get(rt.id) !== rt) return;
        rt.lentNow();
        this.guestLater(rt);
    }

    /** What kinds of tools this machine currently lends to connected servers. */
    lendsNow(): Lendable[] {
        const settings = loadSettings(homedir(), { trusted: false });
        const out: Lendable[] = [];
        if (simulatorsToLend(settings)) out.push("simulator");
        if (browserToLend(settings)) out.push("browser");
        return out;
    }

    /** The user answered what a session lent to this server asked: they're there, and its asks ring again from the start. */
    guestAnswered(name: string) {
        const at = this.lentAt.get(name);
        if (!at) return;
        at.told = [];
        at.summed = undefined;
    }

    /** Whether one more of this sort may be let through for this server now; counted when it may. */
    private lentMay(name: string, sort: "read" | "act" | "browserRead" | "browserAct" | "told"): boolean {
        const at = this.lentAt.get(name) ?? { read: [], act: [], browserRead: [], browserAct: [], told: [] };
        this.lentAt.set(name, at);
        const now = Date.now();
        const times = (at[sort] = at[sort].filter((t) => now - t < 60_000));
        if (times.length >= LENT_PER_MINUTE[sort]) return false;
        times.push(now);
        return true;
    }

    /**
     * A session on one of this machine's servers calls a tool this machine lends. It runs in a session of this
     * machine's own, one per session there (guestFor), under this machine's mode and rules. What's answered is read
     * on the server, so it speaks of this machine as "your Mac".
     */
    async lend(name: string, call: LentCall, signal: AbortSignal): Promise<LentResult> {
        const kind = lendKind(call.tool);
        const tool = kind === "simulator" ? OWN_SIMULATOR_TOOLS.find((t) => t.name === call.tool) : kind === "browser" ? OWN_BROWSER_TOOLS.find((t) => t.name === call.tool) : undefined;
        if (!tool || !kind) return { text: `${call.tool.slice(0, 40)} isn't something your Mac lends.`, isError: true };
        const settings = loadSettings(homedir(), { trusted: false });
        if (kind === "simulator" && !simulatorsToLend(settings)) return { text: "Your Mac's Simulator isn't available now: it's turned off in Cavvy's settings there, or Xcode isn't set up.", isError: true };
        if (kind === "browser" && !browserToLend(settings)) return { text: "Your Mac's browser isn't available now: the desktop app isn't open, or browser lending is turned off in Cavvy's settings there.", isError: true };
        if (!/^[\w.-]{1,120}$/.test(call.session.id)) return { text: "That call isn't one your Mac takes.", isError: true };
        // Removed here, while its connection is still finishing up: nothing more of this machine's is lent to it.
        if (!getServer(name)) return { text: `${name} was removed from the user's Mac, so nothing more runs there.`, isError: true };
        // Only so many a minute, reads counted apart from acts and browser counted apart from simulator.
        const readOnly = isReadOnly(tool, call.input);
        const bucket = kind === "browser" ? (readOnly ? "browserRead" : "browserAct") : readOnly ? "read" : "act";
        if (!this.lentMay(name, bucket)) return { text: `That's more ${kind} calls in a minute than your Mac takes from one machine. Wait a little, then go on.`, isError: true };
        const opening = this.guestFor(name, call.session);
        if (!opening) return { text: `Your Mac's ${kind === "browser" ? "browser" : "Simulator"} is already in use by ${MAX_GUESTS} sessions on this machine. Each is let go a while after it last used it.`, isError: true };
        const rt = await opening;
        // What the session there is called now, for what the user is told of it.
        const title = await lentTitle(call.session.title);
        if (rt.guestSession && rt.guestSession.title !== title) rt.lendsTo({ id: call.session.id, title });
        try {
            return await rt.lend(tool, call.input, signal);
        } finally {
            this.guestLater(rt);
        }
    }

    /**
     * The session here that a session on a server is lent tools through, made when there's none: one per session
     * there. It's never listed: its simulator, browser and what it asks show in the session there, in this machine's
     * windows (offers.session, lentChanged). Undefined when the server has as many as it gets.
     */
    guestFor(name: string, session: { id: string; title: string }): Promise<Runtime> | undefined {
        const key = `${name}\0${session.id}`;
        let opening = this.guests.get(key);
        if (opening) return opening;
        // A session here for each session there that's using it, but not without end.
        if ([...this.guests.keys()].filter((k) => k.startsWith(`${name}\0`)).length >= MAX_GUESTS) return undefined;
        opening = (async () => {
            const folder = join(cavvyHome(), "guests", name);
            mkdirSync(folder, { recursive: true });
            const title = await lentTitle(session.title);
            // Removed meanwhile: no session with a profile that isn't its entry's.
            if (!getServer(name)) throw new Error(`${name} was removed from this Mac.`);
            // In Manual whatever this machine's default: its calls were asked about where they were made (runLent), and
            // Plan would refuse them.
            const rt = await this.host.createSession(folder, { unlisted: true, mode: "default", guestOf: name });
            rt.lendsTo({ id: session.id, title });
            rt.lentNow();
            this.guestLater(rt);
            this.lentChanged(rt);
            return rt;
        })();
        this.guests.set(key, opening);
        opening.catch(() => this.guests.get(key) === opening && this.guests.delete(key));
        return opening;
    }

    /** What this machine has for a server's session that's lent its tools: `rt`, the session here for it, when there is one. */
    lentSession(rt?: Runtime): LentSession {
        const settings = loadSettings(homedir(), { trusted: false });
        const browserOffered = browserToLend(settings);
        return {
            offered: simulatorsToLend(settings),
            browserOffered,
            ...(rt ? { id: rt.id, browserState: rt.browser.state() } : browserOffered ? { browserState: { status: "idle", tabs: [] } } : {}),
            // Said to be this machine's: they show in a session that runs on another.
            // Only what's asked before a call runs (nothing else is asked through such a session).
            asks: (rt?.asks ?? []).flatMap((i) => (i.kind === "permission" ? [i.where ? i : { ...i, where: "On this Mac" }] : [])),
        };
    }

    /**
     * A session that lends to one on a server began, asks, or was answered: this machine's windows that are on that
     * server hear of it, for the session there.
     */
    lentChanged(rt: Runtime, gone = false) {
        const name = rt.guestOf;
        const at = rt.guestSession;
        if (name === undefined || !at) return;
        const lent = this.lentSession(gone ? undefined : rt);
        for (const c of this.host.clients) if (c.machine === name || c.lentShown?.has(`${name}\0${at.id}`)) c.send({ type: "offers.session", name, sessionId: at.id, lent });
        // And its row in the list, in any window, says it waits for the user.
        this.host.machines.serverLinks?.asking(name, at.id, lent.asks.length > 0);
    }

    /**
     * What a session that lends to one on a server has to tell the user (it asks to be allowed something here): told
     * as the session there, by one window. Only so often (LENT_PER_MINUTE): a server gone wrong can't ring the user
     * without end.
     */
    notifyLent(rt: Runtime, name: string, kind: "done" | "permission" | "question" | "plan" | "error", body: string) {
        this.lentChanged(rt);
        if (!this.lentMay(name, "told")) {
            // Said once that there's more, so the user isn't left waiting on a session that never rang. The count
            // starts again when the user answers one (guestAnswered): what's limited is asking unanswered.
            const at = this.lentAt.get(name)!;
            if (Date.now() - (at.summed ?? 0) < 60_000) return;
            at.summed = Date.now();
            body = `More from ${name} is waiting for you.`;
        }
        // A window that's on that server if there is one (the session is in it), else one that shows the other machines.
        const to = [...this.host.clients].find((c) => c.machine === name && c.watching) ?? this.host.machines.oneWatching();
        to?.send({ type: "servers.notify", name, sessionId: rt.guestSession?.id ?? "", kind, title: rt.guestSession?.title ?? name, body, lent: true });
        void fireHooks(rt.settings(), "Notification", { session_id: rt.id, message: `Cavvy: ${body}`, kind, notification_type: kind }, rt.ws.cwd, () => {});
    }

    private guestTimers = new Map<string, ReturnType<typeof setTimeout>>();

    /**
     * Closed once it has sat unused for a good while (GUEST_IDLE_MS), not after the half minute other sessions get:
     * what the user allowed it "for this session" would be asked again by the one that takes its place.
     */
    guestLater(rt: Runtime) {
        clearTimeout(this.guestTimers.get(rt.id));
        const t = setTimeout(() => {
            this.guestTimers.delete(rt.id);
            this.host.unloadIfUnused(rt.id);
        }, this.host.o.guestIdleMs ?? GUEST_IDLE_MS);
        t.unref?.();
        this.guestTimers.set(rt.id, t);
    }

    /**
     * A server removed here: the sessions its sessions were lent tools through close, with their pages. Their way to it
     * was stopped with the removal, so after an Undo the next call starts new ones (with the same browser profile).
     */
    dropGuests(name: string) {
        for (const [key, opening] of this.guests) {
            if (!key.startsWith(`${name}\0`)) continue;
            this.guests.delete(key);
            void opening.then((rt) => this.host.unload(rt), () => undefined);
        }
    }

    /**
     * A session a server's session was lent tools through is over (closed after sitting unused): nothing was ever
     * said in it, so there's no file of it. The next call from that session there gets a new one.
     */
    guestGone(rt: Runtime) {
        clearTimeout(this.guestTimers.get(rt.id));
        this.guestTimers.delete(rt.id);
        if (rt.guestOf && rt.guestSession) {
            const key = `${rt.guestOf}\0${rt.guestSession.id}`;
            if (this.host.browsers.guestBrowsing.delete(key)) this.host.machines.serverLinks?.browsing(rt.guestOf, rt.guestSession.id, false);
        }
        for (const [key, opening] of this.guests) void opening.then((g) => g === rt && this.guests.get(key) === opening && this.guests.delete(key), () => undefined);
        this.lentChanged(rt, true);
    }
}

/**
 * Calls one server's sessions may be lent in a minute: Simulator and Browser counted apart so several browser agent
 * loops on one server don't starve Simulator or hit a single-loop cap (browser: 300 reads / 180 acts per minute,
 * ~5 reads and ~3 acts per second across concurrent loops; simulator: 120 reads / 40 acts per minute).
 * `told`: how often the user is told that one asks.
 */
export const LENT_PER_MINUTE = { read: 120, act: 40, browserRead: 300, browserAct: 180, told: 6 };

/** A server's name for its session, in this machine's own words: the server's title is its to choose. */
export async function lentTitle(title: string): Promise<string> {
    return cleanTitle((await import("../servers/ssh")).printable(title, 80)) || "a session";
}

/** How long a session that lends this machine's tools to one on a server is kept after its last call. */
export const GUEST_IDLE_MS = 30 * 60_000;
