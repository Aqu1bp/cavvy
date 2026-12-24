// A sign-in card's page opens by itself on the phone Sign in was pressed on: for that press, once.

import { createEffect, createRoot, onCleanup } from "solid-js";
import { handleFor } from "../../../gui/src/state/app";
import { openExternal } from "./platform";
import { cardPage } from "./sign-in-page";

/** What the command prints comes in pieces: the link may still grow. */
const WHOLE_MS = 300;
const GIVE_UP_MS = 10 * 60_000;
/** From when the machine heard: it may look first whether that's signed in by now, and then no card comes. */
const NO_CARD_MS = 20_000;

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
 * `card`: the one it was pressed on. Left out for a sign-in put off before, whose card is only coming.
 * `heard`: whether the machine took the press.
 */
export function openPageOf(session: string, card?: string, cards = () => handleFor(session)?.view.state.interactions): { heard(taken: boolean): void } {
    drop(now);
    const press: Press = { session, card, end: () => {} };
    now = press;
    const done = () => drop(press);
    createRoot((end) => {
        const late = setTimeout(done, GIVE_UP_MS);
        press.end = () => (clearTimeout(late), end());
        let ran = false;
        createEffect(() => {
            press.page = undefined;
            const all = cards();
            if (!all) return;
            const it = all.find((x) => x.kind === "signin" && (!press.card || x.id === press.card));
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
    return { heard: (taken) => (taken ? void setTimeout(() => press.card || done(), NO_CARD_MS) : done()) };
}
