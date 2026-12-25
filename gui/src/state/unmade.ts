// A chat from Home that couldn't get a worktree of its own, fetched when that happens. Its error is about the message
// still in that Home's box, so it's over once the message is sent again, the folder itself is picked, or the user leaves
// that Home (told of it somewhere else, they've been back there first).

import { createEffect, createRoot, untrack } from "solid-js";
import { basename } from "@words/format";
import { app, homeOn } from "./app";
import { dismissToast, toast, toasts } from "./toasts";
import { homeDirect, homeKey, homeMaking, setHomeDirect } from "./home";

/** The cards up, by id, each with its Home (homeKey). */
const cards = new Map<number, string>();
const over = (home: string | undefined) => {
    for (const [id, at] of cards) if (at === home) {
        cards.delete(id);
        dismissToast(id);
    }
};
const homeShown = () => (app.activeId === undefined && app.homeCwd ? homeKey(app.homeCwd, homeOn()) : undefined);

createRoot(() => {
    createEffect<string | undefined>((was) => {
        const now = homeShown();
        if (was !== now) over(was);
        return now;
    }, undefined);
    createEffect(() => over(homeDirect()));
    createEffect(() => homeMaking() && over(untrack(homeShown)));
});

export function worktreeFailed(message: string, cwd: string, on: string | undefined) {
    const home = homeKey(cwd, on);
    // Not offered where it was picked meanwhile.
    const label = homeDirect() === home ? undefined : `Work in ${basename(cwd)} instead`;
    toast(message, "error", label ? { label, run: () => void setHomeDirect(home) } : undefined);
    const card = toasts.findLast((t) => t.level === "error" && t.message === message && t.action?.label === label);
    if (card) cards.set(card.id, home);
}
