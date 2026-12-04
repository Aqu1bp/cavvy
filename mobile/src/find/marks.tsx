// Find in a session, outside its bar: which session it's open in (from the
// menu's Find, or a message found on Home), the words it marks in the
// conversation, as the desktop's find marks them (the same colour), and what it
// takes to bring a match's turn in when the session hasn't been sent it yet.

import { createContext, useContext, type RefObject } from "react";
import { Text, type FlatList } from "react-native";
import { foldCase, type Turn } from "@shared/protocol";
import type { OpenSession } from "../state/app";
import { Store, useStore } from "../state/store";
import { usePalette, type Palette } from "../ui/theme";

/** A message found elsewhere (Home's search): the turn holding it is the one shown first. */
export interface FindAt {
    seg: number;
    index: number;
    role: "user" | "assistant";
}

export interface FindRequest {
    key: string;
    query?: string;
    at?: FindAt;
    /** When it was asked: a new ask on the same session starts the bar again. */
    n: number;
}

/** The session Find is open in, if any. */
export const finding = new Store<FindRequest | undefined>(undefined);

export function openFind(key: string, query?: string, at?: FindAt) {
    finding.set({ key, query, at, n: Date.now() });
}

export function closeFind(key?: string) {
    finding.set((f) => (key === undefined || f?.key === key ? undefined : f));
}

/** What's marked in a session's conversation: the query, case-folded. */
export const findMark = new Store<{ key: string; q: string } | undefined>(undefined);

/** The query marked where it's drawn ("" for none). */
export const FindQuery = createContext("");

/** The desktop's find colour (gui/src/styles/tokens.css --find). */
export const findBg = (p: Palette) => (p.scheme === "dark" ? "rgba(255, 196, 0, 0.28)" : "rgba(255, 196, 0, 0.35)");

/** The session's conversation, with what Find looks for marked in it while it's open. */
export function FindMarks({ sessionKey, children }: { sessionKey: string; children: React.ReactNode }) {
    const q = useStore(findMark, (m) => (m?.key === sessionKey ? m.q : ""));
    return <FindQuery.Provider value={q}>{children}</FindQuery.Provider>;
}

/** `text` with each place `q` (case-folded) appears in it marked. */
export function markText(text: string, q: string, bg: string, key = "m"): React.ReactNode {
    if (!q || !text) return text;
    const f = foldCase(text);
    let i = f.indexOf(q);
    if (i < 0) return text;
    const out: React.ReactNode[] = [];
    let at = 0;
    while (i >= 0) {
        if (i > at) out.push(text.slice(at, i));
        out.push(
            <Text key={`${key}.${out.length}`} style={{ backgroundColor: bg }}>
                {text.slice(i, i + q.length)}
            </Text>,
        );
        at = i + q.length;
        i = f.indexOf(q, at);
    }
    if (at < text.length) out.push(text.slice(at));
    return out;
}

/** Plain text (what you wrote), marked. */
export function Marked({ text }: { text: string }) {
    const q = useContext(FindQuery);
    const p = usePalette();
    return <>{markText(text, q, findBg(p))}</>;
}

/**
 * The turns before those the phone has, back to the one holding `pos` (all of them without it), as the desktop's
 * Find brings in a match it hasn't drawn yet. Kept only if nothing came in at the top meanwhile (then asked again).
 */
export async function loadThrough(s: OpenSession, pos?: { seg: number; index: number }): Promise<void> {
    for (let tries = 0; tries < 3; tries++) {
        const view = s.store.get().view;
        const first = view?.turns[0];
        if (!view || !first || !view.earlier) return;
        const page = await s.machine.call("session.turns", { id: s.id, before: first.id, fold: true, ...(pos ? { through: pos } : { all: true }) });
        let took = false;
        s.store.set((x) => {
            if (!x.view || x.view.turns[0]?.id !== first.id) return x;
            took = true;
            return { ...x, view: { ...x.view, turns: [...page.turns, ...x.view.turns], earlier: page.earlier, agents: [...(page.agents ?? []), ...x.view.agents] } };
        });
        if (took) return;
    }
}

// The conversation is an inverted list: a turn's top is shown under the floating header (viewPosition 1, the item's
// far end, which is its top on screen; a negative offset leaves the header's height above it).
let aim: { index: number; viewOffset: number; tries: number } | undefined;

export function scrollToTurn(list: RefObject<FlatList<Turn> | null>, index: number, viewOffset: number) {
    aim = { index, viewOffset, tries: 0 };
    list.current?.scrollToIndex({ index, viewPosition: 1, viewOffset, animated: true });
}

/** A turn not measured yet: scrolled near where it should be, then aimed at again once it's drawn (a few times at most). */
export function retryScroll(list: RefObject<FlatList<Turn> | null>, info: { index: number; averageItemLength: number }) {
    const a = aim?.index === info.index ? aim : (aim = { index: info.index, viewOffset: 0, tries: 0 });
    if (++a.tries > 5) return;
    list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
    setTimeout(() => {
        if (aim === a) list.current?.scrollToIndex({ index: a.index, viewPosition: 1, viewOffset: a.viewOffset, animated: true });
    }, 120);
}
