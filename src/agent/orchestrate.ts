// Orchestrate: one prompt, built by a team of sessions (docs/orchestrate.md).
//
// A lead plans, workers do a task each, checkers compare what was done with
// what was asked. This is the part with no sessions or Git in it: what's kept
// of the work (one file each, under ~/.cavvy/orchestrate), what the agents'
// reports change in it, and `decide`, which says what to do next. Everything
// that can end an agent's turn (done, an error, a limit, a stop, a crash)
// comes down to what `decide` sees of it, so nothing waits on an event that
// was missed. The server does what it says (src/server/orchestrator.ts).

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { ensureDir, paths } from "../config/paths";
import type { PermissionMode } from "../permissions/modes";
import { redactedJson } from "../util/redact";
import { classifyError } from "./goal";

export const ORCHESTRATE_LIMITS = {
    /** Tasks in a row that fail, with none done in between, before the work pauses: nothing else bounds how many agents it may take. */
    fails: 30,
    /** Checks of one task before the lead has to plan it again. */
    rounds: 3,
    /** Checks of the whole in a row that find something to fix, before the work pauses: it goes round in circles. */
    finalRounds: 10,
    /** What the lead needs of the user, in one sentence. */
    need: 200,
    /** Times in a row an agent that stopped early is told to go on without having done anything since. */
    nudges: 3,
    /** And in all, between two reports, whatever it did. */
    nudgesInAll: 20,
    title: 80,
    brief: 12_000,
    report: 6_000,
};

const MINUTE = 60_000;
export const orchestrateTiming = {
    /** How often the work is looked at with nothing having happened: when a retry or a hung turn comes due, and what a missed event costs at most. */
    lookMs: 30_000,
    /** A turn with no sign of life this long is stopped. Longer than any command an agent waits on by itself. */
    hungMs: 60 * MINUTE,
    /** An agent whose turn ended with a command still running in the background is left this long before it's told to go on. */
    backgroundMs: 15 * MINUTE,
    /** Waits after an error that tends to pass; the last one repeats. */
    retryMs: [MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE],
    /** Errors for this long, with nothing in between that worked: the work pauses. */
    failingMs: 12 * 60 * MINUTE,
    /** Agents at once on this machine, for tests: else what it has room for. */
    atOnce: undefined as number | undefined,

    /** Cavvy restarted this often within the hour with the work going on: it may be what brings Cavvy down. */
    restarts: 3,
};

export type TaskState = "waiting" | "working" | "checking" | "merging" | "done" | "failed" | "cancelled";
export type WorkState = "working" | "paused" | "done" | "stopped";
export type Role = "lead" | "worker" | "checker";

export interface Task {
    /** "1", "2"…: how the lead names it. */
    id: string;
    title: string;
    brief: string;
    /** What has to hold, for the checker. */
    doneWhen: string;
    /** Tasks whose work has to be merged first. */
    needs: string[];
    /** provider:model and effort; the lead's when unset. */
    model?: string;
    effort?: string;
    /** The machine it has to run on, when the lead says so: a server's name, or "here". */
    on?: string;
    state: TaskState;
    worker?: string;
    /** The worker's folder, on the machine it's on. */
    folder?: string;
    /** What an agent handed in before its server went away: the next one goes on from there. */
    earlier?: string;
    /** Since when it could start, but for the machine it has to run on. */
    waitsSince?: number;
    /** The commit the worker started from. */
    base?: string;
    checker?: string;
    /** The commit its worker handed in: the one that's checked, and the one that's merged. */
    commit?: string;
    report?: string;
    /** Checks it failed since it was last planned. */
    rounds: number;
    /** What the last check found, or why it failed. */
    found?: string;
    startedAt?: number;
    endedAt?: number;
    /** Lines its change added and removed, once it's merged. */
    added?: number;
    removed?: number;
    /** Git won't merge now for a reason in the lead's folder (uncommitted changes): tried again after the lead's next turn. */
    blocked?: true;
}

/** How one agent's session is going, beyond its turn. */
export interface Member {
    nudges: number;
    nudgesInAll: number;
    /** When it's tried again after an error. */
    retryAt?: number;
    failures: number;
    failingSince?: number;
    /** The user stopped it: it waits for them. */
    held?: true;
    /** It was cut off (a restart, a pause, a stop of ours): it's told to go on. */
    resume?: "restart" | "paused" | "hung";
    /** On a server: what it handed in and how often its turns ended, as far as that was taken up here. */
    outs?: number;
    ends?: number;
}

/** What the user wrote to one of the work's agents, in order, by its place in that chat ([segment, message]). */
export interface Said {
    /** The task its agent was on; none: to the lead. */
    task?: string;
    words: { at: [number, number]; text: string }[];
}

/** An agent's session and the folder it worked in. */
export interface Made {
    session: string;
    folder: string;
    /** A checkout made only to check the whole in: nothing in it is anyone's work. */
    checkout?: true;
    /** The folder was removed. */
    gone?: true;
}

export interface Work {
    v: 1;
    /** The lead's session. */
    id: string;
    title: string;
    /** As the user wrote it. */
    prompt: string;
    /** The user's folder it was started from. */
    project: string;
    /** The branch the user picked to start from: the pull request goes into it. */
    onto?: string;
    /** The lead's folder: a worktree of the work's own, on `branch`. */
    folder: string;
    branch: string;
    base: string;
    /** The mode the user chose: no agent gets a freer one. */
    mode: PermissionMode;
    /** The user put the lead in Plan mode: its plan is theirs to approve. */
    planning?: true;
    state: WorkState;
    /** Why it's paused. */
    note?: string;
    tasks: Task[];
    members: Record<string, Member>;
    /** The check of the whole: under way (`checker` unset until its session is made). */
    final?: { commit: string; checker?: string; heard?: number };
    finalRounds: number;
    /** What the last check of the whole found: gone once one passes. */
    found?: string;
    /** What the lead can't go on without, which only the user can give: the work pauses once its turn is over. */
    stuck?: string;
    /** What the user wrote since the first prompt, by the session they wrote it in. */
    said?: Record<string, Said>;
    /** Every agent's folder, until it's removed and after. */
    made?: Made[];
    /** What the lead handed in as the end. */
    summary?: string;
    /** What the user has to do or decide, from the lead. */
    left: string[];
    /** What agents wanted a yes or an answer for, and went on without. */
    unanswered: string[];
    /** What only the user can give, that an agent asked for: a sign-in, a secret. */
    needs: string[];
    /** The pull request to open once the whole has passed: unset where the user's words say not to. */
    pull?: { title: string; body: string };
    /** Its address, once it's open. */
    pr?: string;
    /** It's over, but for the lead's last message. */
    ending?: true;
    /** The place of that message in the lead's transcript (Runtime.lastTurnPlace). */
    endTurn?: string;
    added?: number;
    removed?: number;
    starts: number;
    /** Tasks that failed since the last one that was done. */
    fails?: number;
    /** The machines its agents may run on, by name (this one is ""); none: all there are. */
    machines?: string[];
    /** Machines that turned out not to work for it, and why: `<name> <model>`, or the name alone. */
    bad?: Record<string, string>;
    /** What servers are still to be told, by name, and how much they've been told. */
    orders?: Record<string, import("../server/outpost").Order[]>;
    ordered?: number;
    /** The servers it had agents on: told when it's over. */
    used?: string[];
    restarts: number[];
    createdAt: number;
    endedAt?: number;
}

export const newMember = (): Member => ({ nudges: 0, nudgesInAll: 0, failures: 0 });

export function memberOf(w: Work, session: string): Member {
    return (w.members[session] ??= newMember());
}

export const activeTasks = (w: Work) => w.tasks.filter((t) => t.state === "working" || t.state === "checking" || t.state === "merging");
/** Neither done nor given up on. */
export const openTasks = (w: Work) => w.tasks.filter((t) => t.state === "waiting" || t.state === "working" || t.state === "checking" || t.state === "merging");

/** How much the user has written since the first prompt. */
export const heard = (w: Work) => Object.values(w.said ?? {}).reduce((n, s) => n + s.words.length, 0);

/** What the user wrote to `session`, as its chat has it from `words[0]` on: a message taken back is gone from it. */
export function hear(w: Work, session: string, words: Said["words"], from: [number, number] | undefined, task?: string) {
    if (!from) return;
    const before = (a: [number, number], b: [number, number]) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
    const kept = (w.said?.[session]?.words ?? []).filter((x) => before(x.at, from));
    const all = [...kept, ...words].slice(-100);
    if (all.length) (w.said ??= {})[session] = { ...(task ? { task } : {}), words: all };
    else if (w.said) delete w.said[session];
}

/** Tasks with nothing to wait for but a free agent. */
export const readyTasks = (w: Work) => w.tasks.filter((t) => t.state === "waiting" && t.needs.every((id) => w.tasks.find((x) => x.id === id)?.state === "done"));

/** What `session` is in the work, if it's working for it now. */
export function roleOf(w: Work, session: string): { role: Role; task?: Task; final?: true } | undefined {
    if (session === w.id) return { role: "lead" };
    if (w.final?.checker === session) return { role: "checker", final: true };
    for (const t of w.tasks) {
        if (t.state === "working" && t.worker === session) return { role: "worker", task: t };
        if (t.state === "checking" && t.checker === session) return { role: "checker", task: t };
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// The plan

export interface PlannedTask {
    id?: unknown;
    title?: unknown;
    brief?: unknown;
    done_when?: unknown;
    needs?: unknown;
    model?: unknown;
    effort?: unknown;
    machine?: unknown;
}

export interface PlanChange {
    /** Working tasks whose brief changed: their workers are told. */
    told: Task[];
    /** Tasks taken out that had an agent on them. */
    stopped: string[];
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** The plan with `tasks` added or changed and `cancel` taken out: all of it, or an error and nothing. */
export function changePlan(w: Work, tasks: PlannedTask[], cancel: string[] = []): PlanChange | { error: string } {
    const next = w.tasks.map((t) => ({ ...t, needs: [...t.needs] }));
    const change: PlanChange = { told: [], stopped: [] };
    const find = (id: string) => next.find((t) => t.id === id);
    for (const id of cancel) {
        const t = find(id);
        if (!t) return { error: `There's no task ${id}.` };
        if (t.state === "done") return { error: `Task ${id} is done and merged, so it can't be cancelled. Plan a task that takes it back out.` };
        // Being merged this moment: what Git does next would be at odds with it.
        if (t.state === "merging") return { error: `Task ${id} has passed its check and is being merged. Plan a task that takes it back out.` };
        for (const s of [t.worker, t.checker]) if (s && (t.state === "working" || t.state === "checking")) change.stopped.push(s);
        t.state = "cancelled";
    }
    let n = Math.max(0, ...next.map((t) => Number(t.id)));
    const added: { t: Task; needs: unknown }[] = [];
    for (const p of tasks) {
        const id = str(p.id);
        const old = id ? find(id) : undefined;
        // An id that isn't there yet is the lead's own numbering: taken if it's the next one, or its `needs` would point elsewhere.
        if (id && !old && id !== String(n + 1)) return { error: `There's no task ${id}. Leave id out to add one; the next is ${n + 1}.` };
        const title = str(p.title) || old?.title || "";
        const brief = str(p.brief) || old?.brief || "";
        const doneWhen = str(p.done_when) || old?.doneWhen || "";
        const name = id ? `Task ${id}` : `Task “${title.slice(0, 40) || "(no title)"}”`;
        if (!title || !brief || !doneWhen) return { error: `${name} needs a title, a brief and done_when.` };
        if (title.length > ORCHESTRATE_LIMITS.title) return { error: `${name}: the title can be up to ${ORCHESTRATE_LIMITS.title} characters.` };
        if (brief.length + doneWhen.length > ORCHESTRATE_LIMITS.brief) return { error: `${name}: brief and done_when together can be up to ${ORCHESTRATE_LIMITS.brief} characters. Split it, or put the detail in a file you commit.` };
        const set = { title, brief, doneWhen, ...(str(p.model) ? { model: str(p.model) } : {}), ...(str(p.effort) ? { effort: str(p.effort) } : {}), ...(str(p.machine) ? { on: str(p.machine) === "any" ? undefined : str(p.machine) } : {}) };
        if (!old) {
            const t: Task = { id: String(++n), ...set, needs: [], state: "waiting", rounds: 0 };
            next.push(t);
            added.push({ t, needs: p.needs });
            continue;
        }
        if (old.state === "done") return { error: `Task ${id} is done and merged. Add a new task for what's still to do.` };
        if (old.state === "checking" || old.state === "merging") return { error: `Task ${id} is being checked. Wait for the result, or cancel it.` };
        Object.assign(old, set);
        // Failed or cancelled: planned again, for a new worker.
        if (old.state !== "working" && old.state !== "waiting") {
            old.state = "waiting";
            old.rounds = 0;
            old.worker = old.checker = old.folder = old.base = old.commit = old.report = old.found = old.waitsSince = old.startedAt = old.endedAt = undefined;
        }
        if (old.state === "working") change.told.push(old);
        added.push({ t: old, needs: p.needs === undefined ? old.needs : p.needs });
    }
    for (const { t, needs } of added) {
        if (needs !== undefined && !Array.isArray(needs)) return { error: `Task ${t.id}: needs is a list of task ids.` };
        t.needs = [...new Set((needs as unknown[] | undefined ?? []).map((x) => String(x).trim()).filter(Boolean))];
        for (const id of t.needs) {
            if (id === t.id || !find(id)) return { error: `Task ${t.id} can't need task ${id}: ${id === t.id ? "that's itself" : "there's no such task"}.` };
        }
    }
    // A circle would wait for itself for ever.
    const clear = new Set<string>();
    const walk = (t: Task, path: string[]): string[] | undefined => {
        if (clear.has(t.id)) return undefined;
        if (path.includes(t.id)) return [...path.slice(path.indexOf(t.id)), t.id];
        for (const id of t.needs) {
            const round = walk(find(id)!, [...path, t.id]);
            if (round) return round;
        }
        clear.add(t.id);
        return undefined;
    };
    for (const t of next) {
        const round = walk(t, []);
        if (round) return { error: `These tasks wait for each other: ${round.join(" → ")}.` };
    }
    // The same objects: what's being done with a task meanwhile (a merge) goes on with the one in the plan.
    w.tasks = next.map((t, i) => (w.tasks[i] ? Object.assign(w.tasks[i], t) : t));
    return change;
}

/** Tasks that wait for one that failed or was cancelled: they can't start until the lead changes the plan. */
export function stuckTasks(w: Work): { task: Task; on: Task }[] {
    return w.tasks.flatMap((task) => {
        if (task.state !== "waiting") return [];
        const on = task.needs.map((id) => w.tasks.find((t) => t.id === id)!).find((t) => t.state === "failed" || t.state === "cancelled");
        return on ? [{ task, on }] : [];
    });
}

/** Why the work can't be handed in yet, or undefined. */
export function notFinished(w: Work): string | undefined {
    const open = openTasks(w);
    if (open.length) return `Tasks still open: ${open.map((t) => `${t.id} (${t.state})`).join(", ")}. Wait for them, or cancel what isn't needed.`;
    const failed = w.tasks.filter((t) => t.state === "failed");
    if (failed.length) return `Failed: ${failed.map((t) => `task ${t.id}`).join(", ")}. Plan each again, or cancel it if the work is whole without it.`;
    return undefined;
}

// ---------------------------------------------------------------------------
// What to do next

/** A member's session as it is now. */
export interface Seen {
    /** A turn runs, or sub-agents of it. */
    busy: boolean;
    /** It waits for the user's answer. */
    asking: boolean;
    /** Something is on its way to it already: a message, a model being set up, a turn about to start. */
    pending: boolean;
    /** It goes on by itself when its usage limit resets. */
    limitUntil?: number;
    /** A command it started still runs in the background. */
    background: boolean;
    /** Nothing goes on here until the user does something: what. */
    needsUser?: string;
    /** It has had its first message. */
    started: boolean;
    /** When it last did anything. */
    lastActive: number;
}

export type Action =
    /** `on`: the machine; "" this one. */
    | { do: "start"; task: Task; on: string }
    | { do: "check"; task?: Task }
    | { do: "merge"; task: Task }
    /** `brief`: its first message, again if it never came. */
    | { do: "tell"; session: string; what: "brief" | "retry" | "nudge" | NonNullable<Member["resume"]> }
    | { do: "interrupt"; session: string }
    /** Its session isn't there any more (Cavvy stopped before it was saved): another takes its place. */
    | { do: "lost"; session: string; task?: Task }
    /** It won't report: the task (or, without one, the check of the whole) is given up on. */
    | { do: "giveUp"; session: string; task?: Task; why: string }
    /** `session`: whose trouble it is. */
    | { do: "pause"; why: string; session: string };

export const NO_PROGRESS = "The lead has stopped making progress.";

/**
 * The next thing to do, or undefined while there's nothing but to wait. Called again after each, until there's none.
 * `place`: the machine a task's agent can start on now, when there's one ("" this one). `later`: its check is being
 * started, or can't be now; the others go on.
 */
export function decide(w: Work, seen: (session: string) => Seen | undefined, now: number, place: (t: Task) => string | undefined, later: (t: Task) => boolean = () => false): Action | undefined {
    if (w.state !== "working") return undefined;
    /** What an agent that owes a report needs now. */
    const owes = (session: string, task?: Task): Action | undefined => {
        const m = memberOf(w, session);
        const s = seen(session);
        if (!s) return { do: "lost", session, task };
        if (m.held) return undefined;
        const other = common(session, m, s);
        if (other !== "idle") return other;
        if (!s.started) return { do: "tell", session, what: "brief" };
        if (s.background && now - s.lastActive < orchestrateTiming.backgroundMs) return undefined;
        if (m.nudges >= ORCHESTRATE_LIMITS.nudges || m.nudgesInAll >= ORCHESTRATE_LIMITS.nudgesInAll) return { do: "giveUp", session, task, why: "It stopped again and again without handing anything in." };
        return { do: "tell", session, what: "nudge" };
    };
    /** What holds for the lead too. "idle": nothing of this, and it isn't doing anything. */
    const common = (session: string, m: Member, s: Seen): Action | undefined | "idle" => {
        if (s.busy && !s.asking && now - s.lastActive >= orchestrateTiming.hungMs) return { do: "interrupt", session };
        if (s.busy || s.asking) return undefined;
        if (s.needsUser) return { do: "pause", why: s.needsUser, session };
        if (s.pending || s.limitUntil !== undefined) return undefined;
        if (m.retryAt !== undefined) return now >= m.retryAt ? { do: "tell", session, what: s.started ? "retry" : "brief" } : undefined;
        if (m.resume) return { do: "tell", session, what: s.started ? m.resume : "brief" };
        return "idle";
    };

    /** Not before its author's turn is over: the check runs in the same folder. */
    const checkable = (t: Task): Action | undefined => {
        if (later(t)) return undefined;
        const s = t.worker ? seen(t.worker) : undefined;
        if (!s?.busy) return { do: "check", task: t };
        return now - s.lastActive >= orchestrateTiming.hungMs ? { do: "interrupt", session: t.worker! } : undefined;
    };

    // One merge at a time, before anything new starts from the branch.
    const merging = w.tasks.find((t) => t.state === "merging" && !t.blocked);
    if (merging) return { do: "merge", task: merging };
    for (const t of w.tasks) {
        const a = t.state === "working" ? owes(t.worker!, t) : t.state === "checking" ? (t.checker ? owes(t.checker, t) : checkable(t)) : undefined;
        if (a) return a;
    }
    if (w.final) {
        const a = w.final.checker ? owes(w.final.checker) : { do: "check" as const };
        if (a) return a;
    }
    const ready = !w.final && !w.stuck ? readyTasks(w) : [];
    for (const task of ready) {
        const on = place(task);
        if (on !== undefined) return { do: "start", task, on };
    }

    const lead = seen(w.id);
    if (!lead) return undefined;
    const m = memberOf(w, w.id);
    // The user stopped it: its agents go on, and it does once they write to it.
    if (m.held) return undefined;
    const other = common(w.id, m, lead);
    if (other !== "idle") return other;
    if (w.stuck) return { do: "pause", why: w.stuck, session: w.id };
    if (!lead.started) return { do: "tell", session: w.id, what: "brief" };
    // The others are at it: the lead hears when there's news. A merge that waits on it is its to clear.
    // So it does when another team has the machine: a task of its own starts once there's room.
    if (w.final || ready.length || activeTasks(w).some((t) => !t.blocked)) return undefined;
    if (lead.background && now - lead.lastActive < orchestrateTiming.backgroundMs) return undefined;
    if (m.nudges >= ORCHESTRATE_LIMITS.nudges || m.nudgesInAll >= ORCHESTRATE_LIMITS.nudgesInAll) return { do: "pause", why: NO_PROGRESS, session: w.id };
    return { do: "tell", session: w.id, what: "nudge" };
}

/** An error that says the conversation no longer fits: another agent can do the task, this one can't go on. */
const TOO_LONG = /context (window|length)|prompt is too long|too many tokens|maximum context|exceeded the model's context/i;

/**
 * A member's turn ended. Returns what an error that won't pass by itself does: `pause` the work, or give up on this
 * agent. Everything else is left to `decide`.
 */
export function turnEnded(w: Work, session: string, end: { reason: string; error?: string; usedTools: boolean; limited?: boolean }, now: number): { pause: string } | { giveUp: string } | undefined {
    const m = memberOf(w, session);
    m.retryAt = undefined;
    // What the user had sent before they stopped it went on after: it isn't stopped any more.
    if (end.reason !== "aborted") m.held = undefined;
    if (session === w.id) for (const t of w.tasks) t.blocked = undefined;
    if (end.reason !== "error") {
        m.failures = 0;
        m.failingSince = undefined;
        if (end.usedTools) m.nudges = 0;
        return undefined;
    }
    const text = (end.error ?? "").replace(/\s+/g, " ").trim() || "The turn stopped with an error.";
    const short = text.length > 300 ? `${text.slice(0, 299)}…` : text;
    if (TOO_LONG.test(text) && session !== w.id) return { giveUp: short };
    if (!end.limited && classifyError(text) === "fatal") return { pause: short };
    m.failingSince ??= now;
    if (now - m.failingSince >= orchestrateTiming.failingMs) return { pause: `Still failing after ${Math.round((now - m.failingSince) / 3_600_000)} hours: ${short}` };
    // One that waits for its limit is started again by its own schedule (Seen.limitUntil), and by this if that gave up.
    const waits = orchestrateTiming.retryMs;
    m.retryAt = now + waits[Math.min(m.failures++, waits.length - 1)]!;
    return undefined;
}

/** It was told to go on, or to start. */
export function told(w: Work, session: string, what: Extract<Action, { do: "tell" }>["what"]) {
    const m = memberOf(w, session);
    m.resume = undefined;
    m.retryAt = undefined;
    if (what !== "nudge") return;
    m.nudges++;
    m.nudgesInAll++;
}

/** It did what it was there for: what counted against it starts over. */
export function progressed(w: Work, session: string) {
    const m = memberOf(w, session);
    m.nudges = m.nudgesInAll = 0;
}

// ---------------------------------------------------------------------------
// On disk

const SESSION_ID = /^[\w.-]{1,120}$/;
const dir = () => join(paths.home(), "orchestrate");
const fileOf = (id: string) => join(dir(), `${id}.json`);

/** Written whole, then put in place: a crash leaves the last one. Throws when it can't be saved. */
export function saveWork(w: Work) {
    ensureDir(dir());
    const tmp = `${fileOf(w.id)}.${process.pid}.tmp`;
    writeFileSync(tmp, redactedJson(w) + "\n", { mode: 0o600 });
    renameSync(tmp, fileOf(w.id));
}

export function loadWorks(): Work[] {
    if (!existsSync(dir())) return [];
    return readdirSync(dir()).flatMap((f) => {
        if (!f.endsWith(".json")) return [];
        try {
            const w = JSON.parse(readFileSync(join(dir(), f), "utf-8")) as Work;
            // An end there was before the first release.
            if ((w.state as string) === "problems") w.state = "stopped";
            return w.v === 1 && SESSION_ID.test(w.id) && f === `${w.id}.json` && Array.isArray(w.tasks) && w.members && typeof w.folder === "string" ? [w] : [];
        } catch {
            return [];
        }
    });
}

export function removeWork(id: string) {
    if (SESSION_ID.test(id)) rmSync(fileOf(id), { force: true });
}
