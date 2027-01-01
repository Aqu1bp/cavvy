// The lead's side of a team's agents on servers (docs/orchestrate.md): for each server that has some, a loop that sends
// what they're to be told and hears how they are and what they've handed in (src/server/outpost.ts answers it there).
// What's to be sent is saved with the work until the server has it, so an agent is told once, whatever goes down.

import { saveWork, type Said, type Seen, type Work } from "../agent/orchestrate";
import { redact } from "../util/redact";
import type { ServerAsk } from "./far-peers";
import type { PlaceNow } from "./orchestrate-places";
import { why } from "./orchestrate-git";
import type { AgentNow, Order, Out, StartAgent, TurnEnd } from "./outpost";

export const farTiming = {
    /** A server that can't be reached this long loses its tasks: they start over elsewhere. */
    movesMs: 10 * 60_000,
    /** Between tries at a server that isn't there. */
    retryMs: 3_000,
    /** How old what's known of a machine may be when the next agent is placed. */
    placeMs: 20_000,
};
const ASK_MS = 30_000;

/** A session on a server, as it's known here. */
export const farOf = (session: string): { on: string; id: string } | undefined => {
    const at = session.indexOf("/");
    return at > 0 ? { on: session.slice(0, at), id: session.slice(at + 1) } : undefined;
};
export const onOf = (session: string | undefined) => (session ? (farOf(session)?.on ?? "") : "");

export interface FarHost {
    servers(): Map<string, ServerAsk>;
    /** Agents of the teams led here that work on a server now. */
    working(on: string): number;
    /** The user still has the server. */
    has(on: string): boolean;
    work(id: string): Work | undefined;
    /** What an agent handed in. False: it couldn't be taken yet (its commit isn't here), and it's tried again. */
    took(w: Work, session: string, out: Out): Promise<boolean>;
    ended(w: Work, session: string, end: TurnEnd): void;
    /** A session there the work knows nothing of. */
    stray(w: Work, session: string): boolean;
    heard(w: Work, session: string, a: AgentNow): void;
    /** What's shown of it may have changed. `saved`: and what's kept. */
    changed(w: Work, saved: boolean): void;
    failed(msg: string, e?: unknown): void;
}

interface Link {
    work: string;
    on: string;
    rev: number;
    agents: Map<string, AgentNow & { at: number }>;
    /** Agents started since it was last asked, by how often it had been: not in its last answer, and not lost for it. */
    fresh: Map<string, number>;
    asked: number;
    /** Since when it can't be reached. */
    away?: number;
    running?: boolean;
    /** It has to be asked once, whether or not there's an agent of the work's there. */
    look?: boolean;
    chain: Promise<void>;
}

const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, any>) : {});
const text = (v: unknown, max: number) => (typeof v === "string" ? redact(v).slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const COMMIT = /^[0-9a-f]{40,64}$/;

function outFrom(v: unknown): Out | undefined {
    const o = obj(v), n = num(o.n);
    if (!n) return undefined;
    if (o.kind === "task" && COMMIT.test(o.commit)) return { n, kind: "task", commit: o.commit, report: text(o.report, 6000) };
    if (o.kind === "late" && COMMIT.test(o.commit)) return { n, kind: "late", commit: o.commit };
    if (o.kind === "blocked") return { n, kind: "blocked", report: text(o.report, 6000), blocked: text(o.blocked, 6000) };
    if (o.kind === "verdict") return { n, kind: "verdict", pass: o.pass === true, findings: text(o.findings, 6000) };
    return undefined;
}

/** What a server said of an agent, kept to the shape it should have. */
function agentFrom(v: unknown): AgentNow | undefined {
    const a = obj(v), s = obj(a.seen), e = obj(a.end);
    if (typeof a.session !== "string" || !/^[\w.-]{1,120}$/.test(a.session)) return undefined;
    const place = (p: unknown): [number, number] | undefined => (Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number" ? [p[0], p[1]] : undefined);
    const strings = (l: unknown) => (Array.isArray(l) ? l.slice(0, 50).map((x) => text(x, 300)).filter(Boolean) : []);
    const words: Said["words"] = (Array.isArray(a.words) ? a.words : []).slice(0, 50).flatMap((w: unknown) => {
        const at = place(obj(w).at);
        return at ? [{ at, text: text(obj(w).text, 4000) }] : [];
    });
    return {
        session: a.session,
        open: a.open === true,
        seen: { busy: s.busy === true, asking: s.asking === true, pending: s.pending === true, background: s.background === true, started: s.started === true, idle: num(s.idle), ...(s.needsUser ? { needsUser: text(s.needsUser, 300) } : {}), ...(typeof s.limitIn === "number" ? { limitIn: s.limitIn } : {}) },
        ...(a.doing ? { doing: text(a.doing, 200) } : {}),
        ...(a.model ? { model: text(a.model, 200) } : {}),
        ...(outFrom(a.out) ? { out: outFrom(a.out) } : {}),
        ends: num(a.ends),
        ...(a.end ? { end: { reason: text(e.reason, 40), usedTools: e.usedTools === true, ...(e.error ? { error: text(e.error, 2000) } : {}), ...(e.limited === true ? { limited: true } : {}) } } : {}),
        ...(a.held === true ? { held: true as const } : {}),
        ...(a.cut === true ? { cut: true as const } : {}),
        ...(a.lost ? { lost: text(a.lost, 300) } : {}),
        ...(place(a.from) ? { from: place(a.from) } : {}),
        words,
        unanswered: strings(a.unanswered),
        needs: strings(a.needs),
    };
}

export function placeFrom(v: unknown): PlaceNow | undefined {
    const p = obj(v);
    if (!num(p.most) || !num(p.cores)) return undefined;
    return { cores: p.cores, memoryGb: num(p.memoryGb), most: Math.max(1, Math.floor(p.most)), load: Math.max(0, Math.min(1, num(p.load))), os: text(p.os, 40) || "Linux", agents: num(p.agents), git: p.git === true };
}

/** A machine as far as it's known: `at` when it was asked, `problem` why it can't be used. */
export type Known = { at: number; now?: PlaceNow; /** Agents there that aren't of a team led here. */ others?: number; problem?: string };

export class FarAgents {
    private links = new Map<string, Link>();
    private known = new Map<string, Known>();
    private asking = new Map<string, Promise<void>>();
    private stopping = false;

    constructor(private host: FarHost) {}

    stop() {
        this.stopping = true;
    }

    // -----------------------------------------------------------------------
    // Machines

    /** What's known of a server, asked again when that's old. */
    async place(on: string): Promise<Known> {
        const k = this.known.get(on);
        if (k && Date.now() - k.at < farTiming.placeMs) return k;
        let run = this.asking.get(on);
        if (!run) {
            run = this.askPlace(on).finally(() => this.asking.delete(on));
            this.asking.set(on, run);
        }
        await run;
        return this.known.get(on)!;
    }

    private async askPlace(on: string) {
        const link = this.host.servers().get(on);
        const k: Known = { at: Date.now() };
        if (!link) k.problem = "Not connected";
        else
            try {
                k.now = placeFrom(await link.ask("team.place", {}, 8_000));
                if (k.now) k.others = Math.max(0, k.now.agents - this.host.working(on));
                if (!k.now) k.problem = "It didn't say what it has";
                else if (!k.now.git) k.problem = "Git isn't installed there";
            } catch (e) {
                k.problem = /unknown method/i.test(why(e)) ? "Needs a newer Cavvy" : "Not answering";
            }
        this.known.set(on, k);
    }

    /** As last heard, without asking. */
    last(on: string): Known | undefined {
        return this.known.get(on);
    }

    // -----------------------------------------------------------------------
    // Agents

    private key = (work: string, on: string) => `${work}\0${on}`;
    private link(work: string, on: string): Link {
        const key = this.key(work, on);
        let l = this.links.get(key);
        if (!l) this.links.set(key, (l = { work, on, rev: 0, agents: new Map(), fresh: new Map(), asked: 0, chain: Promise.resolve() }));
        return l;
    }

    agent(w: Work, session: string): (AgentNow & { at: number }) | undefined {
        const f = farOf(session);
        return f && this.links.get(this.key(w.id, f.on))?.agents.get(f.id);
    }

    /** Since when a server the work has agents on can't be reached. */
    awaySince(w: Work, on: string): number | undefined {
        return this.links.get(this.key(w.id, on))?.away;
    }

    seen(w: Work, session: string): Seen | undefined {
        const f = farOf(session)!;
        const l = this.links.get(this.key(w.id, f.on));
        const a = l?.agents.get(f.id);
        // Not heard of yet, or something's on its way there or back: nothing is decided on old news.
        const wait: Seen = { busy: false, asking: false, pending: true, background: false, started: true, lastActive: Date.now() };
        if (!l || !l.rev || l.away !== undefined) return wait;
        if (w.orders?.[f.on]?.some((o) => o.session === f.id && o.do === "tell")) return wait;
        if (!a && l.fresh.has(f.id)) return wait;
        if (!a || a.lost) return undefined;
        if (a.out && a.out.n > (w.members[session]?.outs ?? 0)) return wait;
        const { idle, limitIn, ...s } = a.seen;
        return { ...s, lastActive: a.at - idle, ...(limitIn !== undefined ? { limitUntil: a.at + limitIn } : {}) };
    }

    /** An agent was started there: it's heard of from the next answer on. */
    expect(w: Work, session: string) {
        const f = farOf(session)!;
        const l = this.link(w.id, f.on);
        l.fresh.set(f.id, l.asked);
    }

    /** What an agent on a server is to do: saved with the work by whoever asks, and sent. */
    order(w: Work, session: string, o: Order extends infer O ? (O extends Order ? Omit<O, "n" | "session"> : never) : never) {
        const f = farOf(session)!;
        const n = (w.ordered = (w.ordered ?? 0) + 1);
        ((w.orders ??= {})[f.on] ??= []).push({ n, session: f.id, ...o } as Order);
        // Kept before it's sent: its number is never given to another.
        try {
            saveWork(w);
        } catch (e) {
            this.host.failed(`orchestrate ${w.id}: couldn't save: ${why(e)}`, e);
        }
        this.go(w, f.on);
    }

    async ask(on: string, method: "team.repo" | "team.start", params: Record<string, unknown> | StartAgent, ms: number): Promise<Record<string, any>> {
        const s = this.host.servers().get(on);
        if (!s) throw new Error(`${on} isn't connected.`);
        return obj(await s.ask(method, params as Record<string, unknown>, ms));
    }

    /** Hears of the work's agents there, as long as there are any or something is to be sent. `look`: once in any case. */
    go(w: Work, on: string, look = false) {
        const l = this.link(w.id, on);
        if (look) l.look = true;
        if (this.stopping) return;
        if (l.running) {
            // It's waiting for news there: what's to be sent goes at once, beside it.
            if (w.orders?.[on]?.length) void this.once(l, false).catch(() => undefined);
            return;
        }
        l.running = true;
        void this.loop(l)
            .catch((e) => this.host.failed(`team ${l.work} on ${on}: ${why(e)}`, e))
            .finally(() => (l.running = false));
    }

    private wanted(l: Link): boolean {
        const w = this.host.work(l.work);
        if (!w || this.stopping) return false;
        return Boolean(l.look || w.orders?.[l.on]?.length || (w.state === "working" && w.tasks.some((t) => (t.state === "working" || t.state === "checking") && (onOf(t.worker) === l.on || onOf(t.checker) === l.on))));
    }

    private async loop(l: Link) {
        while (this.wanted(l)) {
            try {
                await this.once(l, true);
                continue;
            } catch {
                const w = this.host.work(l.work);
                if (w?.orders?.[l.on] && !this.host.has(l.on)) {
                    delete w.orders[l.on];
                    this.host.changed(w, true);
                }
                if (l.away === undefined) {
                    l.away = Date.now();
                    if (w) this.host.changed(w, false);
                }
            }
            const before = Date.now();
            // Nothing's in a hurry with one that has been gone for long.
            const nap = before - (l.away ?? before) > farTiming.movesMs ? farTiming.retryMs * 10 : farTiming.retryMs;
            await Bun.sleep(nap);
            // This machine slept: the server wasn't away all that time.
            if (Date.now() - before > nap + 30_000) l.away = Date.now();
        }
    }

    private async once(l: Link, wait: boolean) {
        const w = this.host.work(l.work);
        const s = this.host.servers().get(l.on);
        if (!w) return;
        if (!s) throw new Error(`${l.on} isn't connected.`);
        const orders = w.orders?.[l.on] ?? [];
        // In pieces an answer's or a message's size allows.
        const some = orders.slice(0, 20);
        const asked = ++l.asked;
        const r = obj(await s.ask("team.sync", { work: w.id, since: l.rev, orders: some, wait: wait && !some.length && !l.look }, ASK_MS));
        l.look = undefined;
        // One after another: two answers can come in together.
        l.chain = l.chain.then(() => this.take(l, r, asked)).catch((e) => this.host.failed(`team ${l.work} on ${l.on}: ${why(e)}`, e));
        await l.chain;
    }

    private async take(l: Link, r: Record<string, any>, asked: number) {
        const w = this.host.work(l.work);
        if (!w || this.stopping) return;
        let saved = false;
        const back = l.away !== undefined;
        l.away = undefined;
        const did = num(r.did), rev = num(r.rev);
        if (w.orders?.[l.on]?.some((o) => o.n <= did)) {
            const left = w.orders[l.on]!.filter((o) => o.n > did);
            if (left.length) w.orders[l.on] = left;
            else delete w.orders[l.on];
            if (!Object.keys(w.orders).length) w.orders = undefined;
            saved = true;
        }
        if (rev < l.rev) return saved ? this.host.changed(w, true) : undefined;
        l.rev = rev;
        for (const [id, when] of l.fresh) if (asked > when) l.fresh.delete(id);
        const at = Date.now();
        const list = (Array.isArray(r.agents) ? r.agents : []).flatMap((a) => agentFrom(a) ?? []);
        l.agents = new Map(list.map((a) => [a.session, { ...a, at }]));
        for (const a of list) {
            const id = `${l.on}/${a.session}`;
            const m = w.members[id];
            if (!m) {
                if (!w.orders?.[l.on]?.some((o) => o.session === a.session) && this.host.stray(w, id)) this.order(w, id, { do: "drop", remove: true }), (saved = true);
                continue;
            }
            this.host.heard(w, id, a);
            // Not while it's being told to go on: what it says of this is older than that.
            if (Boolean(m.held) !== Boolean(a.held) && !w.orders?.[l.on]?.some((o) => o.session === a.session)) (m.held = a.held), (saved = true);
            if (a.cut && !m.resume && w.state === "working") (m.resume = "restart"), (saved = true);
            if (a.out && a.out.n > (m.outs ?? 0) && w.state === "working") {
                if (!(await this.host.took(w, id, a.out))) {
                    // Asked again in a moment, as if it were news.
                    l.look = true;
                    await Bun.sleep(farTiming.retryMs);
                    continue;
                }
                m.outs = a.out.n;
                saved = true;
            }
            if (a.ends > (m.ends ?? 0)) {
                m.ends = a.ends;
                saved = true;
                if (a.end) this.host.ended(w, id, a.end);
            }
        }
        this.host.changed(w, saved || back);
    }
}
