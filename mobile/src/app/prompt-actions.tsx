// What a long press on one of your messages offers, as the desktop does under a prompt and its turn: copy it, fork the
// session from the end of its turn, or rewind to before it.

import { useEffect } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { forkAnchor } from "../../../gui/src/lib/fork";
import { openSession, say, type LiveSession } from "../state/app";
import { Store, useStore } from "../state/store";
import { fork, swapSheet } from "../control/actions";
import { Choice } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";
import { Copy, GitFork, History } from "../ui/icons";

const NONE = new Store<LiveSession>({ loading: true });

export default function PromptActions() {
    const { key: raw, turn: turnId } = useLocalSearchParams<{ key: string; turn: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const s = openSession(sessionKey);
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const turns = useStore(s?.store ?? NONE, (x) => x.view?.turns);
    const i = turns?.findIndex((t) => t.id === turnId) ?? -1;
    const turn = turns?.[i];
    useEffect(() => markShown("message sheet"), []);
    // Gone while the sheet was up (rewound, the session reloaded): nothing left to act on.
    useEffect(() => {
        if (turns && !turn) router.back();
    }, [turns, turn]);
    if (!s || !turns || !turn?.prompt) return null;
    const text = turn.prompt.text;
    const at = !turn.archived && turn.status !== "running" ? forkAnchor(turns, i) : undefined;
    const rewindTo = turn.archived ? undefined : (turn.prompt.index ?? undefined);
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title="Message" />
            <T v="body" tone="fg2" numberOfLines={4} style={{ paddingHorizontal: 20, marginTop: -4, paddingBottom: 10, fontSize: 15, lineHeight: 22 }}>
                {text}
            </T>
            <Choice
                label="Copy"
                icon={<Copy size={20} color={p.fg2} />}
                onPress={() => {
                    router.back();
                    void Clipboard.setStringAsync(text).then(
                        () => say("Copied"),
                        () => say("Couldn't copy", "error"),
                    );
                }}
            />
            {at ? (
                <Choice
                    label="Fork from here"
                    icon={<GitFork size={20} color={p.fg2} />}
                    onPress={() => {
                        router.back();
                        void fork(s, at);
                    }}
                />
            ) : null}
            {rewindTo != null ? <Choice label="Rewind to here" icon={<History size={20} color={p.fg2} />} onPress={() => swapSheet("/rewind", sessionKey, { index: String(rewindTo) })} /> : null}
        </View>
    );
}
