// A sign-in card's page opens by itself on the phone Sign in was pressed on: for that press, once.

import { createEffect, createRoot, onCleanup } from "solid-js";
import type { SessionState } from "@shared/protocol";
import { signInCardFor } from "../../../gui/src/lib/card-keys";
import { handleFor } from "../../../gui/src/state/handles";
import { openExternal } from "./platform";
import { cardPage } from "./sign-in-page";

/** What the command prints comes in pieces: the link may still grow. */
const WHOLE_MS = 300;
const GIVE_UP_MS = 10 * 60_000;

/** The one press followed: a later one takes its place. */
interface Press { session: string; card?: string; page?: string; end(): void }
let now: Press | undefined;

function drop(p: Press | undefined) {
    if (!p || p !== now) return;
    now = undefined;
    p.end();
}

/** Something else was pressed on that card. */
export const dropCard = (session: string, card: string) => { if (now?.session === session && (now.card ?? card) === card) drop(now); };
/** That page was opened by hand. */
export const dropPage = (url: string) => { if (now?.page === url) drop(now); };

/**
 * `of.card`: the one it was pressed on. `of.watch`: a sign-in put off before, whose card is only coming; not if it
 * turns out signed in by now, and then it's no longer listed. Gives what to call when the machine didn't take the press.
 */
export function openPageOf(session: string, of: { card: string } | { watch: string }, state: () => Pick<SessionState, "interactions" | "watches"> | undefined = () => handleFor(session)?.view.state): () => void {
    drop(now);
    const watch = "watch" in of ? of.watch : undefined;
    const press: Press = { session, card: "card" in of ? of.card : undefined, end: () => {} };
    now = press;
    const done = () => drop(press);
    createRoot((end) => {
        const late = setTimeout(done, GIVE_UP_MS);
        press.end = () => (clearTimeout(late), end());
        let ran = false;
        createEffect(() => {
            press.page = undefined;
            const s = state();
            if (!s) return;
            // Signed in by now: a card that's up is another's.
            if (!press.card && !s.watches?.some((w) => w.id === watch)) return queueMicrotask(done);
            const it = s.interactions.find((x) => x.kind === "signin" && (press.card ? x.id === press.card : signInCardFor(watch!, x)));
            // Not come yet, or answered.
            if (it?.kind !== "signin") return void (press.card && queueMicrotask(done));
            press.card = it.id;
            ran ||= Boolean(it.busy);
            const page = cardPage(it, ran);
            if (page === null) return queueMicrotask(done);
            if (!page) return;
            press.page = page;
            const t = setTimeout(() => (done(), void openExternal(page)), WHOLE_MS);
            onCleanup(() => clearTimeout(t));
        });
    });
    return done;
}
