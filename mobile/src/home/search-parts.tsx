// The pieces of searching the sessions: the field at the bottom, where Home's
// own bar is, the results' headings, and the line under them.

import { useRef, useState } from "react";
import { View } from "react-native";
import { TextInput } from "../ui/Input";
import type { Row } from "../state/app";
import type { Hit, useMessageSearch } from "../sessions/search";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { Search, X } from "../ui/icons";

export const BAR = 48;

type Head = { head: true; key: string; label: string; first: boolean };
export type Item = Row | Head | Hit;

/** Search: the sessions whose titles match, then the messages that say it. */
export function withMessages(rows: Row[], hits: Hit[]): Item[] {
    if (!hits.length) return rows;
    return [...rows, { head: true, key: "head:messages", label: "Messages", first: !rows.length }, ...hits];
}

/** Under search results: what wasn't searched, or still is. */
export function SearchNote({ said, empty }: { said: ReturnType<typeof useMessageSearch>; empty: boolean }) {
    // Nothing listed yet: the empty list says it's searching.
    const line = said.state === "slow" ? (empty ? undefined : "Searching messages…") : said.state === "waiting" ? undefined : said.missed.length ? `Couldn't search ${said.missed.join(", ")}` : said.partial ? "Some older sessions weren't searched." : undefined;
    return line ? (
        <T v="sub" tone="fg3" style={{ paddingHorizontal: 18, paddingTop: empty ? 6 : 16 }}>
            {line}
        </T>
    ) : null;
}

export function Heading({ label, first }: { label: string; first: boolean }) {
    return (
        <T v="label" tone="fg3" numberOfLines={1} accessibilityRole="header" style={{ paddingHorizontal: 18, paddingTop: first ? 14 : 20, paddingBottom: 6 }}>
            {label}
        </T>
    );
}

export function SearchBar({ query, setQuery, onDone }: { query: string; setQuery: (s: string) => void; onDone: () => void }) {
    const p = usePalette();
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    // What it opened with, once: a starting text that follows the query is set again on each key, and drops the keys still on their way.
    const [initial] = useState(query);
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ flex: 1, height: BAR, borderRadius: 14, backgroundColor: p.fill1, borderWidth: 1.5, borderColor: p.accent, flexDirection: "row", alignItems: "center", paddingLeft: 12, paddingRight: 4, gap: 8 }}>
                <Search size={19} color={p.fg3} strokeWidth={2} />
                <TextInput
                    ref={input}
                    autoFocus
                    defaultValue={initial}
                    onChangeText={setQuery}
                    placeholder="Search sessions"
                    placeholderTextColor={p.fg3}
                    returnKeyType="search"
                    autoCorrect={false}
                    autoCapitalize="none"
                    accessibilityLabel="Search sessions"
                    style={{ flex: 1, color: p.fg, fontSize: 16, height: BAR - 3 }}
                />
                {query ? (
                    <Tap accessibilityLabel="Clear search" onPress={() => (input.current?.clear(), setQuery(""), input.current?.focus())} style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}>
                        <View style={{ width: 21, height: 21, borderRadius: 10.5, backgroundColor: p.fill3, alignItems: "center", justifyContent: "center" }}>
                            <X size={13} color={p.fg2} strokeWidth={2.5} />
                        </View>
                    </Tap>
                ) : null}
            </View>
            <Tap accessibilityRole="button" accessibilityLabel="Close search" onPress={onDone} style={{ height: BAR, paddingHorizontal: 10, justifyContent: "center", borderRadius: 10 }}>
                <T weight="600" style={{ fontSize: 15.5, lineHeight: 20, color: p.accentText }}>
                    Cancel
                </T>
            </Tap>
        </View>
    );
}
