// What the two clients read about a session for its row.
import type { SessionSummary } from "@shared/protocol";
import { machine } from "../lib/platform";
import { awayOf } from "../lib/session-status";
import { promptPreview } from "../../../src/transcript/review-comments";
import { app, handleFor, rowOf, type SessionHandle } from "./app";

export function sessionTitle(h?: SessionHandle, listed?: SessionSummary): string {
    if (h?.view.state.title) return h.view.state.title;
    // Untitled: as its row names it (after its first prompt), not after the first of the turns this window has.
    const row = listed ?? (h && rowOf(h.id));
    if (row && row.title !== "New session") return row.title;
    const first = h?.view.turns.find((t) => t.prompt)?.prompt?.text;
    return (first !== undefined ? promptPreview(first).slice(0, 80) : undefined) ?? "New session";
}

/** main or master: most sessions are on it, so the row doesn't say it. */
export const usualBranch = (branch: string | undefined) => branch === "main" || branch === "master";

export function branchOf(s: SessionSummary, active = s.id === app.activeId): string | undefined {
    if (active) return handleFor(s.id)?.view.state.branch;
    // The projects are the window's machine's: a folder at the same path on another isn't one of them.
    return handleFor(s.id)?.view.state.branch ?? (s.machine === machine ? app.projects.find((p) => p.path === s.cwd)?.branch : undefined);
}

/** The model it last used: the open session's own, else the one it was saved with. */
export function modelOf(s: SessionSummary): string | undefined {
    return handleFor(s.id)?.view.state.model?.ref ?? s.model;
}

/** A row's session was at work when its machine was last heard from, and can't be heard now (awayOf). */
export const away = (s: SessionSummary) => awayOf(s, app.conn === "open", s.machine === machine);
export const AWAY_WORDS = { reconnecting: "Reconnecting", offline: "Offline" } as const;

export type RowStatus = "away" | "working" | "needs" | "failed" | "stopped" | "done" | "idle";

/** How a row's session is doing, as the design's status glyph says it. */
export function rowStatus(s: SessionSummary, unread?: boolean, off = away(s)): RowStatus {
    if (off) return "away";
    if (s.making || s.status === "running") return "working";
    if (s.status === "waiting") return "needs";
    if (s.status === "error") return "failed";
    if (s.team?.paused || s.team?.problems) return "stopped";
    if (s.stopped && (unread || s.messages > 0)) return "stopped";
    return s.messages > 0 || unread || s.woke ? "done" : "idle";
}
