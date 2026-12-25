
import { readJsonCached, readJson, writeJson } from "../config/settings";
import { cavvyHome } from "../config/paths";
import { join } from "path";
import { SUGGEST_LIMITS } from "../agent/suggest-limits";
import type { RunMember, SessionSummary } from "./protocol";
import type { WorktreeMarker } from "../git/worktrees";
import type { KnownSuggestion } from "../agent/suggestions";
import type { RunRecord } from "./runs";
import type { SettleStore } from "./auto-settle";
import type { SnoozeStore, SnoozeEntry } from "./snooze";

export interface GuiStore extends SnoozeStore, SettleStore {
    recent?: { path: string; at: number }[];
    pinned?: string[];
    archived?: string[];
    settled?: string[];
    /** Sessions started together from one prompt (runs.start), newest first. */
    runs?: RunRecord[];
    /** Worktrees removed with nothing in them as their sessions were archived (archiveAndRemove), by session, oldest first: made again as the session's opened. */
    unusedRemoved?: Record<string, UnusedRemoved>;
    /** Sessions started from suggested tasks (tasks.start), by their origin key, newest first: a repeat start finds its session. */
    suggestedTasks?: { key: string; session: string; at: number }[];
    /**
     * Suggested tasks' sessions whose first prompt a hook refused after the start was answered: listed while nothing is
     * said in them, and `text`, that prompt, put back in a window's composer until one has it (then dropped).
     */
    taskDrafts?: { session: string; text?: string; at: number }[];
    /** Worktrees a suggested task's start made and then failed, by origin key, with the commit each was left at. */
    taskWorktrees?: { key: string; path: string; branch: string; commit: string; at: number }[];
    /** What sessions have suggested, by repository, newest sessions first: what the other sessions there are told (suggestionsKept). */
    suggested?: KnownSuggestion[];
    /** When each session was last on a window's screen with something new to see (noteSeen): read and unread, for every window. */
    seen?: Record<string, number>;
}

/** `restoredAt`: its Git entry's time once it's made again (putBackWorktree), till its session's opened. */
/** `ownTrust`: its trust was its own (someone else's code: trustOwnOnly), and is again once it's made again. */
export interface UnusedRemoved { main: string; path: string; marker: WorktreeMarker; restoredAt?: number; ownTrust?: true }

/** Each session's place in a run. */
export function runMembers(store: GuiStore): Map<string, RunMember> {
    const out = new Map<string, RunMember>();
    for (const r of store.runs ?? []) for (const [order, s] of r.sessions.entries()) out.set(s.id, { id: r.id, label: r.label, cwd: r.cwd, model: s.model, modelName: s.modelName, order, ...(s.outcome ? { outcome: s.outcome === "working" ? "stopped" : s.outcome } : {}) });
    return out;
}

/** How many suggestions wait for the user in each session, as last kept (suggestionsKept) and while they still count. */
export function waitingBySession(store: GuiStore): Map<string, number> {
    const out = new Map<string, number>();
    const since = Date.now() - SUGGEST_LIMITS.knownMs;
    for (const k of store.suggested ?? []) if (k.state === "pending" && k.at >= since && !k.trashed) out.set(k.session, (out.get(k.session) ?? 0) + 1);
    return out;
}

/** The store's lists as sets, for asking about many sessions at once. */
export type StoreLists = { pinned: Set<string>; archived: Set<string>; settled: Set<string>; runs: Map<string, RunMember>; woke: Set<string>; snoozed: Record<string, SnoozeEntry>; neverSettle: Set<string>; /** Suggestions waiting for the user, by session (GuiStore.suggested): a row's count while its session isn't open. */ waiting: Map<string, number>; seen: Record<string, number> };

export let listsOf: { store: GuiStore; lists: StoreLists } | undefined;

export function storeLists(store: GuiStore): StoreLists {
    // The store read is frozen and kept until the file changes: so are these.
    if (listsOf?.store !== store) listsOf = { store, lists: { pinned: new Set(store.pinned ?? []), archived: new Set(store.archived ?? []), settled: new Set(store.settled ?? []), runs: runMembers(store), woke: new Set(store.woke ?? []), snoozed: store.snoozed ?? {}, neverSettle: new Set(store.neverSettle ?? []), waiting: waitingBySession(store), seen: store.seen ?? {} } };
    return listsOf.lists;
}

export const storeFile = () => join(cavvyHome(), "gui.json");

/** The store's lists of session ids. */
export const STORE_FLAGS = ["pinned", "archived", "settled"] as const;

/** As it is on disk, read again only once it's changed: it's read for every session's summary. Frozen: updateStore changes it. */
export function readStore(): GuiStore {
    return readJsonCached<GuiStore>(storeFile()) ?? {};
}

/** Best effort: false when it couldn't be saved. */
export function updateStore(fn: (s: GuiStore) => void): boolean {
    const s = readJson<GuiStore>(storeFile()) ?? {};
    fn(s);
    try {
        writeJson(storeFile(), s, 0o600);
        return true;
    } catch {
        return false;
    }
}

/** A row's snooze (snooze.ts): when it wakes, or that it woke and hasn't been opened since. */
export function snoozeOf(id: string, lists: StoreLists): Pick<SessionSummary, "snoozedUntil" | "woke" | "neverSettle" | "seenAt"> {
    const until = lists.snoozed[id]?.until;
    const seen = lists.seen[id];
    return { ...(until !== undefined ? { snoozedUntil: until } : {}), ...(lists.woke.has(id) ? { woke: true as const } : {}), ...(lists.neverSettle.has(id) ? { neverSettle: true as const } : {}), ...(typeof seen === "number" ? { seenAt: seen } : {}) };
}
