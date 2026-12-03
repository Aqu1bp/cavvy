// Find in the conversation, in place of the session's header: "3 of 12", ↑ for
// the match before, ↓ for the one after, × to close. The machine finds them in
// the whole session (session.find), counted as the desktop counts them. It
// starts on the latest; a match's turn is brought in when the phone hasn't
// been sent it yet, then scrolled to, the words marked in it.

import { useEffect, useRef, useState, type RefObject } from "react";
import { ActivityIndicator, View, type FlatList } from "react-native";
import { TextInput } from "../ui/Input";
import { foldCase, type SessionFindMatch, type Turn } from "@shared/protocol";
import { say, type OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { lift } from "../ui/Glass";
import { Round, ROUND } from "../ui/Round";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { ChevronDown, ChevronUp, Search, X } from "../ui/icons";
import { finding, findMark, loadThrough, scrollToTurn, type FindAt, type FindRequest } from "./marks";

/** More than this and the count says "N+" (the server stops there: gui/src/lib/find-text.ts MAX_MATCHES). */
const MAX_MATCHES = 5000;
const GONE = "That message isn't here any more.";

/** The match for a message found on Home: in the turn holding it (the last that starts at or before it), from its prompt or its reply as the hit was. */
function anchorIndex(ms: SessionFindMatch[], at: FindAt): number {
    let turn: string | undefined;
    for (const m of ms) if (m.pos && (m.pos.seg < at.seg || (m.pos.seg === at.seg && m.pos.index <= at.index))) turn = m.turnId;
    if (!turn) return -1;
    let first = -1;
    for (let i = 0; i < ms.length; i++) {
        if (ms[i]!.turnId !== turn) continue;
        if ((ms[i]!.part === "prompt") === (at.role === "user")) return i;
        if (first < 0) first = i;
    }
    return first;
}

export function FindBar({ s, list, data, top, header, request }: { s: OpenSession; list: RefObject<FlatList<Turn> | null>; data: Turn[]; top: number; header: number; request: FindRequest }) {
    const p = usePalette();
    const [query, setQuery] = useState(request.query ?? "");
    const typed = useRef(request.query ?? "");
    const typing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const [found, setFound] = useState<{ q: string; ms: SessionFindMatch[] } | undefined>();
    const foundRef = useRef(found);
    foundRef.current = found;
    const [error, setError] = useState<string | undefined>();
    const [slow, setSlow] = useState(false);
    const [cur, setCur] = useState(-1);
    const shown = useRef<{ q: string; m: SessionFindMatch } | undefined>(undefined);
    const anchor = useRef(request.at);
    /** The turn to scroll to once the list has it. */
    const want = useRef<string | undefined>(undefined);
    const dataRef = useRef(data);
    dataRef.current = data;
    // Asked again when a turn starts or ends (not as a reply streams), or the phone's been sent earlier ones.
    const turnsKey = useStore(s.store, (x) => {
        const v = x.view;
        const last = v?.turns[v.turns.length - 1];
        return `${(v?.turns.length ?? 0) + (v?.earlier ?? 0)}:${last?.id}:${last?.status}`;
    });

    useEffect(() => {
        findMark.set(query ? { key: s.key, q: foldCase(query) } : undefined);
    }, [query, s.key]);
    // Opened from the menu: the field takes the keyboard once the menu's sheet has gone (not while it's leaving).
    // From a message found on Home, it's that message that's shown, not the keyboard.
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    useEffect(() => {
        if (request.query) return;
        const t = setTimeout(() => input.current?.focus(), 350);
        return () => clearTimeout(t);
    }, []);
    useEffect(
        () => () => {
            clearTimeout(typing.current);
            findMark.set(undefined);
            // Leaving the session closes it (a newer ask, on Home, has its own).
            finding.set((f) => (f?.n === request.n ? undefined : f));
        },
        [],
    );

    const asked = useRef(0);
    useEffect(() => {
        const q = query;
        const mine = ++asked.current;
        setError(undefined);
        if (!q) {
            setFound(undefined);
            setSlow(false);
            return;
        }
        // A quiet spinner only for a query with no count yet (not while it's asked again as turns come in).
        const t = foundRef.current?.q === q ? undefined : setTimeout(() => mine === asked.current && setSlow(true), 400);
        s.machine
            .call("session.find", { id: s.id, query: q })
            .then((r) => mine === asked.current && setFound({ q, ms: r.matches }))
            .catch((e: Error) => mine === asked.current && setError(e.message || "Couldn't search"))
            .finally(() => {
                clearTimeout(t);
                if (mine === asked.current) setSlow(false);
            });
        return () => clearTimeout(t);
    }, [query, turnsKey, s]);

    const aimAt = (turnId: string) => {
        want.current = undefined;
        const index = dataRef.current.findIndex((t) => t.id === turnId);
        if (index >= 0) requestAnimationFrame(() => scrollToTurn(list, index, -(header + 8)));
    };

    const reveal = async (m: SessionFindMatch) => {
        want.current = m.turnId;
        if (dataRef.current.some((t) => t.id === m.turnId)) return aimAt(m.turnId);
        try {
            await loadThrough(s, m.pos);
        } catch (e) {
            if (want.current === m.turnId) want.current = undefined;
            return say((e as Error).message || "Couldn't load it", "error");
        }
        if (want.current !== m.turnId) return;
        // In the list now: scrolled to once it's drawn with it (below). Not there at all: gone since it was found.
        if (dataRef.current.some((t) => t.id === m.turnId)) aimAt(m.turnId);
        else if (!s.store.get().view?.turns.some((t) => t.id === m.turnId)) {
            want.current = undefined;
            say(GONE);
        }
    };
    useEffect(() => {
        const id = want.current;
        if (id && data.some((t) => t.id === id)) aimAt(id);
    }, [data]);

    const go = (k: number, q: string, ms: SessionFindMatch[]) => {
        if (!ms.length) return;
        const i = (k + ms.length) % ms.length;
        const m = ms[i]!;
        setCur(i);
        shown.current = { q, m };
        void reveal(m);
    };

    useEffect(() => {
        if (!found || found.q !== query) return;
        const { q, ms } = found;
        if (!ms.length) {
            setCur(-1);
            shown.current = undefined;
            return;
        }
        const at = anchor.current;
        if (at) {
            anchor.current = undefined;
            const k = anchorIndex(ms, at);
            if (k < 0) say(GONE);
            return go(k >= 0 ? k : ms.length - 1, q, ms);
        }
        // The same query, asked again as turns came in: the match shown stays.
        const was = shown.current;
        if (was?.q === q) {
            const k = ms.findIndex((m) => m.turnId === was.m.turnId && m.part === was.m.part && m.n === was.m.n);
            if (k >= 0) return setCur(k);
        }
        go(ms.length - 1, q, ms);
    }, [found]);

    const step = (d: number) => found && found.q === query && go(cur + d, found.q, found.ms);
    const n = found && found.q === query ? found.ms.length : undefined;
    const count = !query ? "" : error ? error : n === undefined ? "" : !n ? "No matches" : `${cur + 1} of ${n >= MAX_MATCHES ? `${MAX_MATCHES}+` : n}`;
    const close = () => finding.set((f) => (f?.n === request.n ? undefined : f));

    return (
        <View style={{ position: "absolute", top, left: 16, right: 16, height: ROUND, flexDirection: "row", alignItems: "center", gap: 10 }}>
            <View
                accessibilityRole="search"
                style={[
                    {
                        flex: 1,
                        height: ROUND,
                        borderRadius: ROUND / 2,
                        backgroundColor: p.ctl,
                        borderWidth: hairline,
                        borderColor: p.ctlStroke,
                        flexDirection: "row",
                        alignItems: "center",
                        paddingLeft: 14,
                        paddingRight: 4,
                        gap: 6,
                    },
                    lift(p, 2),
                ]}
            >
                <Search size={18} color={p.fg3} />
                <TextInput
                    ref={input}
                    defaultValue={request.query}
                    onChangeText={(v) => {
                        typed.current = v;
                        clearTimeout(typing.current);
                        typing.current = setTimeout(() => setQuery(v), 250);
                    }}
                    // Return: the match before (it starts on the latest); typed faster than the count, it counts now.
                    onSubmitEditing={() => {
                        if (typed.current !== query) {
                            clearTimeout(typing.current);
                            setQuery(typed.current);
                        } else step(-1);
                    }}
                    submitBehavior="submit"
                    placeholder="Find in conversation"
                    placeholderTextColor={p.fg3}
                    returnKeyType="search"
                    autoCorrect={false}
                    autoCapitalize="none"
                    accessibilityLabel="Find in conversation"
                    style={{ flex: 1, color: p.fg, fontSize: 16, height: ROUND }}
                />
                {slow ? (
                    <ActivityIndicator size="small" color={p.fg3} style={{ marginRight: 8 }} />
                ) : count ? (
                    <T v="meta" tone={error ? "danger" : "fg3"} numberOfLines={1} accessibilityLiveRegion="polite" style={{ maxWidth: 130, marginRight: n && n > 1 ? 0 : 10 }}>
                        {count}
                    </T>
                ) : null}
                {n && n > 1 ? (
                    <>
                        <Tap accessibilityRole="button" accessibilityLabel="Previous match" onPress={() => step(-1)} style={{ width: 36, height: 38, alignItems: "center", justifyContent: "center" }}>
                            <ChevronUp size={21} color={p.fg} strokeWidth={2} />
                        </Tap>
                        <Tap accessibilityRole="button" accessibilityLabel="Next match" onPress={() => step(1)} style={{ width: 36, height: 38, alignItems: "center", justifyContent: "center" }}>
                            <ChevronDown size={21} color={p.fg} strokeWidth={2} />
                        </Tap>
                    </>
                ) : null}
            </View>
            <Round accessibilityLabel="Close find" onPress={close}>
                <X size={21} color={p.fg} strokeWidth={2} />
            </Round>
        </View>
    );
}
