// Where a plan's limits stand now, from the last report and the time: the one
// place that decides it for every surface (the GUI's rail, Usage, model picker
// and composer; the terminal's /cost). Usage starts again when a window
// resets, so a window whose reset has passed since the report is reset, not
// still at the figure it was reported at. Pure, so both apps and the tests use it.

import type { PlanLimits } from "./protocol";

/** Older than this, a report's figures may be out of date: they're shown with its time. */
export const STALE_MS = 15 * 60_000;

/**
 * Claude Code's windows that count only some models, by the family they cover (LimitWindow.scope): reached, they
 * stop those models, not the plan. Its "Fable limit" counts the models on its overage-included allowlist, Fable's.
 */
export const CLAUDE_SCOPES: Readonly<Record<string, string>> = { seven_day_opus: "opus", seven_day_sonnet: "sonnet", seven_day_overage_included: "fable" };

export interface WindowNow {
    id: string;
    label: string;
    /** 0-100; undefined when the CLI didn't say, or the window has reset since it did. */
    pct?: number;
    /** At its limit now (and not reset since). */
    reached: boolean;
    /** Its reset has passed since the report: usage started again then. */
    reset: boolean;
    /** When it resets (ms), or when it did (`reset`). */
    resetsAt?: number;
    /** The model family it counts ("fable"), when it's one of some models' (LimitWindow.scope): reached, it stops those only. */
    scope?: string;
    /** The ids of the models it counts, when the CLI listed them (LimitWindow.models). */
    models?: string[];
    /** Reached, but carried on credits (a model limit's own: LimitWindow.credits). */
    credits?: boolean;
}

/** Report the number the CLI gave even if it stopped a turn short of 100%. */
export function windowReading(w: Pick<WindowNow, "label" | "pct" | "reached">): string {
    return [w.label, w.pct !== undefined ? `${w.pct}%` : undefined, w.reached ? "reached" : undefined].filter(Boolean).join(" ");
}

export interface PlanNow {
    windows: WindowNow[];
    /** A limit of the whole plan is reached now (and hasn't reset since). */
    reached: boolean;
    /** Windows of some models (scope) reached now: those models are stopped, the plan's others aren't. */
    partly: WindowNow[];
    /** Reached with no window to show for it (a bare rejection): the whole plan's, for every model. */
    planStop: boolean;
    /** Reached, but turns go on past it, billed to credits. */
    usingCredits: boolean;
    /** When a reached limit lifts (ms), when known. */
    liftsAt?: number;
    /** When the oldest figure shown was reported: a window kept from an earlier report has that one's time. */
    reportedAt: number;
    /** Reported long enough ago that the figures may be out of date. */
    stale: boolean;
    /**
     * The fullest window of the whole plan (not a model's) that hasn't reset since the report. A plan of groups
     * (Antigravity's): the fullest of the groups not stopped, of all once every one is.
     */
    top?: WindowNow;
}

/** Undefined when there's nothing to show. */
export function planNow(l: PlanLimits | undefined, now: number): PlanNow | undefined {
    if (!l || (!l.windows.length && !l.reached && !l.creditBalance)) return undefined;
    const passed = (t?: number) => t !== undefined && t <= now;
    const windows = l.windows.map((w): WindowNow => {
        const reset = passed(w.resetsAt);
        // As the CLI said (rejected, or allowed), else a full window is.
        const reached = !reset && (w.reached ?? (w.usedPercent ?? 0) >= 100);
        return { id: w.id, label: w.label, pct: reset ? undefined : w.usedPercent, reached, reset, resetsAt: w.resetsAt, ...(w.scope ? { scope: w.scope } : {}), ...(w.models ? { models: w.models } : {}), ...(w.credits === undefined ? {} : { credits: w.credits }) };
    });
    const planWide = (w: WindowNow) => w.reached && !w.scope;
    // A plan whose every window is a listed group of models' (Antigravity's groups: never Claude Code's, whose report
    // may name only a model's window) is at its limit once each group has one reached: no model is left. It lifts
    // when the first group's does.
    const grouped = windows.length > 0 && windows.every((w) => w.scope && w.models);
    const groupLifts = grouped ? [...new Set(windows.map((w) => w.scope!))].map((g) => windows.filter((w) => w.scope === g && w.reached)) : [];
    const allGroups = grouped && groupLifts.every((ws) => ws.length > 0);
    const partly = allGroups ? [] : windows.filter((w) => w.reached && w.scope);
    // A stop the CLI reported (a turn was refused) stands until its own reset; with none known, until every window
    // has reset. The windows decide what's reached: the stop adds something only when no window is reached (a bare
    // rejection, a turn's stop with nothing else said), and then it's the whole plan's, for every model.
    const stopLive = Boolean(l.reached) && (l.resetsAt !== undefined ? !passed(l.resetsAt) : !(windows.length && windows.every((w) => w.reset)));
    const planStop = stopLive && !windows.some((w) => w.reached);
    const reached = windows.some(planWide) || planStop || allGroups;
    const blocking: (number | undefined)[] = windows.filter(planWide).map((w) => w.resetsAt);
    // Every group stopped: the soonest a group's last reached limit lifts (unknown if any of that group's is).
    if (allGroups && !blocking.length && !planStop) {
        const lifts = groupLifts.map((ws) => (ws.some((w) => w.resetsAt === undefined) ? undefined : Math.max(...ws.map((w) => w.resetsAt!))));
        const known = lifts.filter((t): t is number => t !== undefined);
        blocking.push(known.length ? Math.min(...known) : undefined);
    }
    // A stop with no window reached (none blocking): it lifts at its own reset, unknown if it said none.
    if (planStop) blocking.push(l.resetsAt);
    const known = blocking.filter((t): t is number => t !== undefined);
    const liftsAt = reached && !blocking.includes(undefined) && known.length ? Math.max(...known) : undefined;
    // A reached window goes on, on credits, by its own word, else the plan's (Claude Code's extra usage).
    for (const w of windows) if (w.reached && w.credits === undefined && l.credits !== undefined) w.credits = l.credits;
    // The plan's own figure: a window of the whole plan's, never a model's (reached or not). A plan of groups
    // (Antigravity's): the fullest of the groups that still let turns run, as the others are said as models' limits
    // reached (partly); the fullest of all once every group is stopped.
    const fullest = (ws: WindowNow[]) => ws.filter((w) => w.pct !== undefined).sort((a, b) => b.pct! - a.pct!)[0];
    const stopped = new Set(partly.map((w) => w.scope));
    const top = !grouped ? fullest(windows.filter((w) => !w.scope)) : fullest(allGroups ? windows : windows.filter((w) => !stopped.has(w.scope)));
    const reportedAt = reportedOf(l, now);
    return {
        windows,
        reached,
        partly,
        planStop,
        // Each reached window of the plan by its own say, else the plan's; a stop with none by the plan's.
        usingCredits: reached && (planStop ? l.credits === true : windows.filter(allGroups ? (w) => w.reached : planWide).every((w) => w.credits === true)),
        liftsAt,
        reportedAt,
        stale: now - reportedAt > STALE_MS,
        top,
    };
}

/** When the oldest figure still shown was reported (a window that has reset shows none): the plan's report, or a window kept from an earlier one. */
export function reportedOf(l: PlanLimits, now: number): number {
    return Math.min(l.at, l.creditBalance?.at ?? l.at, ...l.windows.filter((w) => w.resetsAt === undefined || w.resetsAt > now).map((w) => w.at ?? l.at));
}

/** Aliases a CLI serves as one model or another, by mode: each may be any of them. */
const MODE_ALIASES: Readonly<Record<string, readonly string[]>> = { opusplan: ["opus", "sonnet"] };

/**
 * Whether a model limit's window (its scope: a model family, a model slug) covers a model: its id has the scope's word,
 * by the model the CLI said it served (`resolved`) where known, else by its id. An alias that names no model
 * ("default") can't be told: undefined, which callers take as "may be covered" rather than ignore a limit that may
 * stop it. Display names ("Default (recommended)") aren't read: they aren't the account's own resolution. A window
 * that lists its models (`models`, Antigravity's groups) covers exactly those.
 */
export function covers(scope: string, model: { id: string; resolved?: string } | undefined, models?: readonly string[]): boolean | undefined {
    if (!model) return undefined;
    if (models) {
        const id = model.resolved || model.id;
        if (models.includes(id)) return true;
        return !model.resolved && /^(default|auto|best)?$/i.test(id) ? undefined : false;
    }
    // An alias served as one model or another by mode ("opusplan": Opus in plan mode, Sonnet otherwise) may be either,
    // whatever it was served as last: the next turn may be in the other mode.
    const alias = MODE_ALIASES[model.id.toLowerCase()];
    if (alias) return alias.includes(scope) ? undefined : false;
    const id = (model.resolved || model.id).toLowerCase();
    if (id.includes(scope)) return true;
    return !model.resolved && /^(default|auto|best)?$/.test(id) ? undefined : false;
}

/**
 * A plan as every surface names it: the CLI and its plan ("Claude Code Max", "Codex Plus"; the CLI alone until it
 * has said which plan), and the account's name too when the CLI has more than one.
 */
export function planTitle(cli: { name: string; agentCli?: { accounts?: readonly { id: string; name: string; plan?: string }[] } } | undefined, accountId = "default", fallback = ""): { title: string; plan: string; account?: string } {
    const accounts = cli?.agentCli?.accounts ?? [];
    const account = accounts.find((a) => a.id === accountId);
    const plan = account?.plan ? `${cli!.name} ${account.plan.charAt(0).toUpperCase()}${account.plan.slice(1)}` : cli?.name ?? fallback;
    const name = accounts.length > 1 ? account?.name ?? (accountId === "default" ? "Default" : accountId) : undefined;
    return { title: name ? `${plan} · ${name}` : plan, plan, ...(name ? { account: name } : {}) };
}
