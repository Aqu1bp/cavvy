// What the reader opened or closed, by session and row: kept while the app runs, as the window keeps its rows' folds.

import { createSignal, type Signal } from "solid-js";

const sessions = new Map<string, Map<string, Signal<boolean | undefined>>>();
function of(session: string, key: string): Signal<boolean | undefined> {
    let rows = sessions.get(session);
    if (!rows) sessions.set(session, (rows = new Map()));
    let s = rows.get(key);
    if (!s) rows.set(key, (s = createSignal<boolean>()));
    return s;
}
export const isOpen = (session: string, key: string, otherwise = false) => of(session, key)[0]() ?? otherwise;
/** Opened or closed by hand: it goes on opening where it is. */
export const touched = (session: string, key: string) => of(session, key)[0]() !== undefined;
export const setOpen = (session: string, key: string, open: boolean) => void of(session, key)[1](open);

const texts = new Map<string, Signal<string | undefined>>();
/** Something fetched for one row (its whole output), by key. */
export function fetched(key: string): Signal<string | undefined> {
    let s = texts.get(key);
    if (!s) texts.set(key, (s = createSignal<string>()));
    return s;
}
