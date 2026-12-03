// The pieces of searching the sessions that every Home layout shares: the
// field at the bottom, the results' headings, and the line under them.

import { useRef, useState } from "react";
import { View } from "react-native";
import { TextInput } from "../ui/Input";
import type { Row } from "../state/app";
import type { Hit, useMessageSearch } from "../sessions/search";
import { lift } from "../ui/Glass";
import { GLASS, Pane, Round } from "../ui/Round";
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
        <T v="sub" tone="fg3" style={{ paddingHorizontal: 28, paddingTop: empty ? 6 : 16 }}>
            {line}
        </T>
    ) : null;
}

export function Heading({ label, first }: { label: string; first: boolean }) {
    return (
        <T v="sub" tone="fg3" numberOfLines={1} accessibilityRole="header" style={{ paddingHorizontal: 28, paddingTop: first ? 0 : 22, paddingBottom: 6 }}>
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
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <View
                style={[
                    {
                        flex: 1,
                        height: BAR,
                        borderRadius: BAR / 2,
                        flexDirection: "row",
                        alignItems: "center",
                        paddingLeft: 16,
                        paddingRight: 8,
                        gap: 8,
                    },
                    GLASS ? null : lift(p, 2),
                ]}
            >
                <Pane radius={BAR / 2} />
                <Search size={19} color={p.fg3} />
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
                    style={{ flex: 1, color: p.fg, fontSize: 17, height: BAR }}
                />
                {query ? (
                    <Tap accessibilityLabel="Clear search" onPress={() => (input.current?.clear(), setQuery(""), input.current?.focus())} style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}>
                        <X size={17} color={p.fg3} />
                    </Tap>
                ) : null}
            </View>
            <Round size={BAR} accessibilityLabel="Close search" onPress={onDone}>
                <X size={21} color={p.fg} strokeWidth={2} />
            </Round>
        </View>
    );
}
