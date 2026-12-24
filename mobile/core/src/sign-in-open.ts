// A sign-in card's page opens by itself on the phone Sign in was pressed on: for that press, once.

import { createEffect, createRoot, onCleanup } from "solid-js";
import { handleFor } from "../../../gui/src/state/app";
import { openExternal } from "./platform";
import { cardPage } from "./sign-in-page";

/** What the command prints comes in pieces: the link may still grow. */
const WHOLE_MS = 300;
const GIVE_UP_MS = 10 * 60_000;
let waiting: (() => void) | undefined;

export function dropPage() {
    waiting?.();
    waiting = undefined;
}

/** `card`: the one it was pressed on. Left out for a sign-in put off before, whose card is only coming. */
export function openPageOf(session: string, card?: string) {
    dropPage();
    createRoot((end) => {
        const late = setTimeout(dropPage, GIVE_UP_MS);
        waiting = () => (clearTimeout(late), end());
        let id = card, ran = false;
        createEffect(() => {
            const all = handleFor(session)?.view.state.interactions;
            if (!all) return;
            const it = all.find((x) => x.kind === "signin" && (!id || x.id === id));
            // Not come yet, or answered.
            if (it?.kind !== "signin") return void (id && queueMicrotask(dropPage));
            id = it.id;
            ran ||= Boolean(it.busy);
            const page = cardPage(it, ran);
            if (page === null) return queueMicrotask(dropPage);
            if (!page) return;
            const t = setTimeout(() => (dropPage(), void openExternal(page)), WHOLE_MS);
            onCleanup(() => clearTimeout(t));
        });
    });
}
