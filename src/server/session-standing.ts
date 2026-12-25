// Where a session stands in the list, as the user (or time) put it: pinned, set aside, snoozed until a time and woken, seen, settled by itself after days idle.
import { homedir } from "os";
import { loadScope } from "../config/settings";
import { findSessionAnywhere } from "../agent/session-list";
import { RpcError } from "../util/rpc-error";
import type { SessionSummary } from "./protocol";
import { Runtime } from "./runtime";
import { notePlay, settleDue, settleable } from "./auto-settle";
import { updateStore, readStore, type StoreLists } from "./gui-store";
import { Alarm, forget, checkSnoozeUntil, woken, dueWakes, nextWake } from "./snooze";
import { autoSettleDays } from "./auto-settle";
import type { EngineOptions, EngineClient } from "./engine";
import type { ServerEvent } from "./protocol/events";
import type { SideChats } from "./side-chats";

/** What it needs of the engine. */
export interface SessionStandingHost {
    broadcast(ev: ServerEvent): void;
    readonly clients: Set<EngineClient>;
    listSessions(limit?: number, archived?: boolean): SessionSummary[];
    log(msg: string): void;
    now(): number;
    readonly o: Pick<EngineOptions, "startCwd">;
    readonly runtimes: Map<string, Runtime>;
    sessionChanged(rt: Runtime, listed?: boolean): unknown;
    readonly sideChats: Pick<SideChats, "discardSideChat" | "dropClosedSideChat">;
    readonly stopping: boolean;
    summaryOf(rt: Runtime, lists?: StoreLists): SessionSummary;
    readonly summarySent: Map<string, string>;
}

export class SessionStanding {
    constructor(private readonly host: SessionStandingHost) {}

    /** Wakes snoozed sessions: the one timer, set for the next one due (snooze.ts). */
    readonly alarm = new Alarm({ now: () => this.host.now(), fire: () => this.sweep(), maxDelayMs: ALARM_MAX_MS });

    /** How often each session was settled ("settled") or snoozed since Cavvy started: whether it was put away again since. */
    private readonly puts = { settled: new Map<string, number>(), snoozed: new Map<string, number>() };

    private putAway(id: string, how: "settled" | "snoozed") {
        this.puts[how].set(id, (this.puts[how].get(id) ?? 0) + 1);
    }

    /** How session `id` is put away now: what backInPlay is told a message found. */
    aside(id: string) {
        const store = readStore();
        return { settled: Boolean(store.settled?.includes(id)), until: store.snoozed?.[id]?.until, puts: { settled: this.puts.settled.get(id), snoozed: this.puts.snoozed.get(id) } };
    }

    /** Settled or snoozed, a session is back among the active ones once it's sent to. `before`: how it was as the message came. */
    backInPlay(rt: Runtime, before: ReturnType<SessionStanding["aside"]>) {
        const now = this.aside(rt.id);
        // Put away while the message waited to be taken: that came after it, and stays.
        const settled = now.settled && before.settled && now.puts.settled === before.puts.settled;
        const awake = now.until === undefined || (now.until === before.until && now.puts.snoozed === before.puts.snoozed);
        if (!settled && !(awake && (now.until !== undefined || readStore().woke?.includes(rt.id)))) return;
        updateStore((s) => {
            if (settled) s.settled = (s.settled ?? []).filter((x) => x !== rt.id);
            if (awake) forget(s, rt.id);
        });
        if (awake && now.until !== undefined) this.armAlarm();
        this.host.sessionChanged(rt);
    }

    /** Pin, set aside or archive (the GUI's own lists), and tell every window. */
    setFlag(id: string, key: "pinned" | "settled" | "archived", on: boolean) {
        if (key === "settled" && on) this.putAway(id, key);
        updateStore((s) => {
            const list = new Set(s[key] ?? []);
            if (on) list.add(id);
            else list.delete(id);
            s[key] = [...list];
            // Archived, it's out of the list: a snooze has nothing left to bring back.
            if (key === "archived" && on) forget(s, id);
            // Brought back by hand: it isn't settled again by itself until it's been idle the setting's days from now.
            if ((key === "settled" || key === "archived") && !on) notePlay(s, id, this.host.now());
        });
        // Archived, its side chat goes.
        const parent = key === "archived" && on ? this.host.runtimes.get(id) : undefined;
        const side = parent?.sideChat ? this.host.runtimes.get(parent.sideChat) : undefined;
        if (side) void this.host.sideChats.discardSideChat(side);
        if (parent) this.host.sideChats.dropClosedSideChat(id);
        this.upsertRow(id, { [key]: on });
    }

    /**
     * A window shows the session: what it has to see is seen (SessionSummary.seenAt), for every window, unless it's at
     * work (that's never unread, and its end is seen once it comes). Written only when there's something new since it
     * was last seen. `tell`: its row is sent now (sessionChanged sends it itself).
     */
    noteSeen(rt: Runtime, tell = true) {
        if (rt.status === "running" || rt.side || rt.guest) return;
        const summary = this.host.summaryOf(rt);
        if (summary.seenAt !== undefined && summary.updatedAt <= summary.seenAt) return;
        if (!this.recordSeen(rt.id, Math.max(this.host.now(), summary.updatedAt))) return;
        if (tell) this.host.sessionChanged(rt);
    }

    /** A window shows session `id` where it can be read. */
    seenOn(id: string): boolean {
        return [...this.host.clients].some((c) => c.reading?.has(id));
    }

    /** Session `id` seen as of `at` (GuiStore.seen). False when it couldn't be saved. */
    recordSeen(id: string, at: number): boolean {
        return updateStore((s) => {
            const seen = { ...s.seen, [id]: at };
            // Only so many: the least lately seen go (their windows' own say, as before seenAt).
            const ids = Object.keys(seen);
            if (ids.length > MAX_SEEN) for (const old of ids.sort((x, y) => seen[x]! - seen[y]!).slice(0, ids.length - MAX_SEEN)) delete seen[old];
            s.seen = seen;
        });
    }

    /** Every window hears how a session's row is now. */
    upsertRow(id: string, over?: Partial<SessionSummary>, known?: SessionSummary) {
        const rt = this.host.runtimes.get(id);
        // A side chat has no row.
        if (rt?.side) return;
        // One that isn't open is read from its file, in whichever list its flags now put it.
        const summary = rt ? this.host.summaryOf(rt) : (known ?? this.host.listSessions(1000).find((s) => s.id === id) ?? this.host.listSessions(1000, true).find((s) => s.id === id));
        if (!summary) return;
        const session = { ...summary, ...over };
        // What sessionChanged next compares with: it's what the windows have now.
        if (rt) this.host.summarySent.set(id, JSON.stringify(session));
        this.host.broadcast({ type: "sessions.upsert", session });
    }

    /** Snoozed until `until`, or (null) woken now by the user's hand. */
    snooze(id: string, until: unknown) {
        if (until === null) {
            if (!readStore().snoozed?.[id]) return;
            this.wake(id, false);
            return;
        }
        const at = checkSnoozeUntil(until, this.host.now());
        if (at === undefined) throw new RpcError("Choose a time in the next year.", "invalid");
        const rt = this.host.runtimes.get(id);
        if (rt?.status === "waiting") throw new RpcError("This session is waiting for you. Answer it first.", "busy");
        if (!rt && !findSessionAnywhere(id)) throw new RpcError(`No session ${id}`, "not_found");
        this.putAway(id, "snoozed");
        updateStore((s) => {
            woken(s, id, false);
            s.snoozed = { ...s.snoozed, [id]: { until: at, ...(rt?.busy ? { turn: true as const } : {}) } };
        });
        this.upsertRow(id);
        this.armAlarm();
    }

    /**
     * Back in the list: by itself (its time, or it needs you: its row says it woke until it's opened, unless a window
     * shows it now), or by the user's hand. Waking by itself, a settled one is back in play: it's come back to be looked at.
     */
    private wake(id: string, self: boolean) {
        const mark = self && ![...this.host.clients].some((c) => c.shown === id);
        updateStore((s) => {
            woken(s, id, mark);
            if (self && s.settled?.includes(id)) s.settled = s.settled.filter((x) => x !== id);
            notePlay(s, id, this.host.now());
        });
        this.upsertRow(id);
        this.armAlarm();
    }

    /** It needs you (`why`), or the turn it was snoozed in ended: a snoozed session wakes early. */
    wakeEarly(id: string, why: "asks" | "turn") {
        const e = readStore().snoozed?.[id];
        if (e && (why === "asks" || e.turn)) this.wake(id, true);
    }

    /** Wakes what's due, and sets the timer for the next. */
    sweep() {
        if (this.host.stopping) return;
        for (const id of dueWakes(readStore(), this.host.now())) this.wake(id, true);
        this.settleAt = this.autoSettle();
        this.armAlarm();
    }

    /** When the last sweep found the next session due to settle (undefined: none, or auto-settle off). */
    private settleAt: number | undefined;

    /**
     * The one timer, for whichever comes first: the next snooze's wake or the next settle. With auto-settle on it's
     * always set, since sessions idle from now on come due too: settling is by the day, so with nothing snoozed it
     * can wait hours.
     */
    armAlarm() {
        const wake = nextWake(readStore());
        const settle = this.settleAt ?? (this.autoSettleDays() ? this.host.now() + SETTLE_CHECK_MS : undefined);
        const next = wake === undefined ? settle : settle === undefined ? wake : Math.min(wake, settle);
        this.alarm.arm(next, wake === undefined ? SETTLE_CHECK_MS : undefined);
    }

    /** The setting's days (0: off), from the user's settings on this machine. */
    private autoSettleDays(): number {
        return autoSettleDays(loadScope("user", this.host.o.startCwd ?? homedir()).autoSettleDays);
    }

    /** Settles the sessions idle the setting's days, at once and in one write; when the next will be due. */
    private autoSettle(): number | undefined {
        const days = this.autoSettleDays();
        if (!days) return undefined;
        const store = readStore();
        const shown = new Set([...this.host.clients].map((c) => c.shown));
        const list = this.host.listSessions(1000);
        const { due, next } = settleDue(
            list.map((s) => {
                const rt = this.host.runtimes.get(s.id);
                return { ...s, busy: rt ? !rt.idle : false, shown: shown.has(s.id) };
            }),
            store,
            days,
            this.host.now(),
        );
        if (!due.length) return next;
        const settled = new Set(due);
        if (!updateStore((s) => (s.settled = [...new Set([...(s.settled ?? []), ...due])]))) return next;
        this.host.log(`Settled ${due.length} session${due.length === 1 ? "" : "s"} idle ${days} day${days === 1 ? "" : "s"} or more`);
        for (const s of list) if (settled.has(s.id)) this.upsertRow(s.id, { settled: true }, s);
        return next;
    }

    /**
     * Its pull request is known merged or closed (its PR row, read as it's shown): with auto-settle on, it's settled,
     * once. Not one working or waiting, pinned, snoozed or kept in play.
     */
    prEnded(rt: Runtime) {
        const store = readStore();
        if (!this.autoSettleDays() || store.prSettled?.includes(rt.id)) return;
        const s = this.host.summaryOf(rt);
        if (!settleable({ ...s, busy: !rt.idle }, store)) return;
        updateStore((x) => {
            x.settled = [...new Set([...(x.settled ?? []), rt.id])];
            x.prSettled = [...(x.prSettled ?? []), rt.id].slice(-500);
        });
        this.upsertRow(rt.id, { settled: true });
    }

    /** Never settled by itself (`on`), or as any other again. */
    neverSettle(id: string, on: boolean) {
        if (!this.host.runtimes.has(id) && !findSessionAnywhere(id)) throw new RpcError(`No session ${id}`, "not_found");
        updateStore((s) => {
            const list = new Set(s.neverSettle ?? []);
            if (on) list.add(id);
            else list.delete(id);
            s.neverSettle = [...list];
            if (!on) notePlay(s, id, this.host.now());
        });
        this.upsertRow(id);
        if (!on) this.sweep();
    }
}

/** How often a far-off wake is checked again: a laptop's sleep holds timers back (snooze.ts Alarm). */
export const ALARM_MAX_MS = 10 * 60_000;

/** Sessions whose read state is kept (GuiStore.seen). */
export const MAX_SEEN = 2000;

/** The same with nothing snoozed, only sessions to settle (by the day). */
export const SETTLE_CHECK_MS = 6 * 3600_000;
