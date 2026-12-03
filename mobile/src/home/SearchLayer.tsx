// Search, over Home: the page clears to the sessions whose titles match and
// the messages that say it, with the field at the bottom under the thumb,
// where Home's own bar was.

import { useMemo, useState } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { BAR, Heading, SearchBar, SearchNote, withMessages, type Item } from "./search-parts";
import { HitRow } from "../sessions/HitRow";
import { SessionRow } from "../sessions/SessionRow";
import { useMessageSearch } from "../sessions/search";
import { T } from "../ui/Text";
import { hairline, usePalette } from "../ui/theme";
import { useHomeRows } from "./data";

export function SearchLayer({ onDone }: { onDone: () => void }) {
    const p = usePalette();
    const { rows, unread } = useHomeRows();
    const insets = useSafeAreaInsets();
    const [query, setQuery] = useState("");
    const said = useMessageSearch(query, true);
    const items = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return [] as Item[];
        return withMessages(
            rows.filter((r) => r.title.toLowerCase().includes(q) || r.projectName.toLowerCase().includes(q)),
            said.hits,
        );
    }, [rows, query, said.hits]);
    return (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: p.base }]}>
            <FlatList
                data={items}
                keyExtractor={(r) => r.key}
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ paddingTop: insets.top + 8, paddingBottom: insets.bottom + BAR + 40 }}
                renderItem={({ item, index }) => ("head" in item ? <Heading label={item.label} first={item.first} /> : "hit" in item ? <HitRow hit={item} /> : <SessionRow row={item} unread={unread.has(item.key)} first={index === 0} />)}
                ListFooterComponent={query.trim() ? <SearchNote said={said} empty={!items.length} /> : undefined}
                ListEmptyComponent={
                    query.trim() && said.state !== "waiting" ? (
                        <T v="sub" tone="fg3" style={{ paddingHorizontal: 18, paddingTop: 14 }}>
                            {said.state === "slow" ? "Searching messages…" : "Nothing matches"}
                        </T>
                    ) : undefined
                }
            />
            {/* The bar rides the keyboard: over it, the home indicator's strip isn't there to clear. */}
            <KeyboardStickyView offset={{ opened: insets.bottom - 6 }} style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingTop: 10, paddingHorizontal: 16, paddingBottom: insets.bottom + 4, backgroundColor: p.base, borderTopWidth: hairline, borderTopColor: p.line }}>
                <SearchBar query={query} setQuery={setQuery} onDone={onDone} />
            </KeyboardStickyView>
        </View>
    );
}
