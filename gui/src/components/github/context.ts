// What the parts of a pull request's screen share: the pull request as read, what can be done to it, and the ways
// from one part to another (a thread's file in Files, a failing check's log to a session).

import { createContext, useContext } from "solid-js";
import type { GhDiffSide, GhPrAction, GhPrDetail } from "@shared/protocol";
import type { PrTab } from "./nav";

export interface PrView {
    number: number;
    pr: () => GhPrDetail;
    act: (action: GhPrAction) => Promise<GhPrDetail>;
    /** Nothing offers to change it: the repository is archived. */
    readOnly: () => boolean;
    /** Checks it out in a worktree and opens a session there, its message box starting with `message` when given. */
    workOn: (message?: string) => void;
    /** Someone else's text (a thread, a failing check's log) into the message box of the session working on it. */
    send: (text: string) => void;
    openTab: (tab: PrTab) => void;
    /** Files, at a file (and its lines). */
    openFile: (path: string, at?: { line?: number; side?: GhDiffSide }) => void;
    /** Submit review… */
    review: () => void;
    /** The diff on screen moves to the newest commits. */
    showChanges: () => void;
    /** Commits that arrived since the diff on screen was read: how many (0: none; -1: some, uncounted, after a force push). */
    newCommits: () => number;
}

export const PrContext = createContext<PrView>();
export const usePr = (): PrView => {
    const v = useContext(PrContext);
    if (!v) throw new Error("No pull request here");
    return v;
};
