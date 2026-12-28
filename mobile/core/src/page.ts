// Pages: the settings, the pickers and the dialogs, each said as titled sections of a few kinds of row, which Swift
// draws the same way everywhere. What a row does is an action by name (act.ts); what it opens is another page.

import { createSignal } from "solid-js";
import { app, reportError, wasDeleted } from "../../../gui/src/state/app";
import { view } from "./view";

/** An action and what it's given; a control adds its value (`on`, `value` or `text`). */
export type Do = [name: string, params?: Record<string, unknown>];
export interface PageRow {
    /** `row`: a line that may do or open something. `field`: typed in, sent as it's submitted (`draft`: as it's typed). */
    k: "row" | "toggle" | "pick" | "field" | "button" | "note" | "meter" | "code" | "md" | "wait" | "date";
    id: string;
    label?: string;
    detail?: string;
    value?: string;
    /** Code: its label (a field: what's typed), or its value. */
    mono?: boolean | "value";
    /** An SF Symbol, or whose mark it has. */
    icon?: string;
    provider?: string;
    /** A label's colour, six hex digits; or whose picture, as machine `on` gets it. */
    dot?: string;
    face?: { login: string; on: string; team?: boolean };
    /** Chosen, of the rows beside it. */
    on?: boolean;
    off?: boolean;
    busy?: boolean;
    tone?: "danger" | "warning" | "good" | "accent" | "dim";
    options?: { id: string; label: string; detail?: string; off?: boolean }[];
    placeholder?: string;
    secret?: boolean;
    lines?: number;
    draft?: boolean;
    /** Last edit applied to a draft field that the core can replace (Generate, Undo). */
    ack?: number;
    pct?: number;
    add?: number;
    del?: number;
    do?: Do;
    /** A page it opens, with its params. */
    go?: [page: string, params?: Record<string, unknown>];
    /** Asked before it's done. */
    sure?: { title: string; text?: string; yes: string };
    /** What else can be done with it: its menu. */
    more?: { label: string; do: Do; tone?: "danger"; sure?: PageRow["sure"] }[];
    /** Not now: something else is under way. */
    moreOff?: boolean;
    /** Done: the sheet it's on closes. */
    closes?: boolean;
}
export interface Section {
    title?: string;
    foot?: string;
    rows: (PageRow | false | undefined | null | "")[];
}
export interface Page {
    title: string;
    sub?: string;
    /** What it's showing: another one starts at its top, with nothing typed. */
    at?: string;
    sections: (Section | false | undefined | null | "")[];
    /** Typed above it: `do` gets `text`. */
    search?: { text: string; placeholder: string; do: Do };
    buttons?: (PageRow | false | undefined)[];
    /** Asked again by pulling it down. */
    refresh?: Do;
    empty?: string;
    loading?: boolean;
    error?: string;
}

export function openingError(id?: string) {
    if (!id) return;
    if (wasDeleted(id)) return "That session was deleted.";
    return app.opening?.id === id ? app.opening.error : undefined;
}

/** Says what page `name` shows. */
export function page<P extends object = Record<string, never>>(name: string, make: (p: P) => () => Page | undefined) {
    view<P>(`page:${name}`, (p) => {
        const value = make(p);
        return () => {
            const v = value();
            if (!v) return null;
            const kept = <T>(l: (T | false | undefined | null | "")[]) => l.filter(Boolean) as T[];
            return { ...v, buttons: v.buttons && kept(v.buttons), sections: kept(v.sections).map((s) => ({ ...s, rows: kept(s.rows) })).filter((s) => s.rows.length || s.title || s.foot) };
        };
    });
}

/** What a page asked a machine for: `get()` as it stands, `again()` to ask once more. Kept while the page is open. */
export function asked<T>(ask: () => Promise<T> | undefined) {
    const [value, setValue] = createSignal<T>();
    const [error, setError] = createSignal<string>();
    const [busy, setBusy] = createSignal(false);
    let n = 0;
    const again = async () => {
        const mine = ++n;
        setBusy(true);
        try {
            const v = await ask();
            if (mine === n) setValue(() => v), setError(undefined);
        } catch (e) {
            if (mine === n) setError((e as Error)?.message ?? String(e));
        } finally {
            if (mine === n) setBusy(false);
        }
    };
    void again();
    return { get: value, set: (v: T) => (n++, setValue(() => v), setBusy(false)), error, busy, again };
}

/** Runs it, saying what went wrong as the window does: true when it worked. */
export async function tried(run: () => unknown): Promise<boolean> {
    try {
        await run();
        return true;
    } catch (e) {
        reportError(e);
        return false;
    }
}
