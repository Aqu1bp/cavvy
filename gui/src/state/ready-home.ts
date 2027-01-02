// A first message being typed on Home: its session, in a worktree of its own, can be made and its agent started by the
// time it's sent (session.ready). Not part of what the window loads to start: loaded once the lists are in
// (lib/after-lists.ts), and listens from then on.

import { createEffect, createRoot } from "solid-js";
import { app, homeAt, homeOwnWorktree, homeShownMode, rpc, startPicked } from "./app";
import { comparison } from "./comparison";
import { teamOn } from "./orchestrate";

/** What the server was last told, and when. */
let told: { key: string; at: number } | undefined;
/** Told again while they type: it keeps what it made for some minutes after (READY_KEEP_MS, src/server/engine.ts). */
const AGAIN_MS = 30_000;

function typed(text: string) {
    const cwd = app.homeCwd;
    // Not a command, nor a message to several models (each gets a worktree as it's sent), nor a team's (its lead gets one of its own).
    if (app.activeId !== undefined || !cwd || !text.trim() || /^[/!]/.test(text) || comparison.picks() || teamOn() || !homeOwnWorktree()) return;
    const { there } = homeAt(), mode = homeShownMode(), from = startPicked(cwd, there?.on);
    const key = JSON.stringify([cwd, there?.on, mode, from]), now = Date.now();
    if (told?.key === key && now - told.at < AGAIN_MS) return;
    told = { key, at: now };
    // Only a head start: a server that can't (an older one) makes the session when it's sent.
    void (there?.link ?? rpc).call("session.ready", { cwd, mode, from }).catch(() => undefined);
}

// The phone runs this code without a page.
globalThis.document?.addEventListener?.("input", (e) => {
    const box = e.target;
    if (box instanceof HTMLTextAreaElement && box.matches(".home .composer-input:not([data-shell])")) typed(box.value);
});

// The one made was that session's: the next message typed on Home needs another.
createRoot(() => createEffect(() => app.activeId !== undefined && (told = undefined)));
