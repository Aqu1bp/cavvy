// Sign-ins put off with Later, as the desktop keeps them above its message box:
// each says what isn't signed in (and where), with Sign in to bring its card back
// and × to stop waiting for it. The one whose card is up isn't shown beside it.

import { View } from "react-native";
import type { SessionState, WatchInfo } from "@shared/protocol";
import { putOffSignIn, signInCardFor, signInMark } from "../../../gui/src/lib/card-keys";
import { say, type OpenSession } from "../state/app";
import { Glass } from "../ui/Glass";
import { ProviderIcon } from "../ui/ProviderIcon";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { KeyRound, X } from "../ui/icons";

export function SignInLater({ s, state }: { s: OpenSession; state: SessionState }) {
    const rows = (state.watches ?? []).filter((w) => w.kind === "sign-in" && !state.interactions.some((i) => i.kind === "signin" && signInCardFor(w.id, i)));
    if (!rows.length) return null;
    return (
        <Glass solid radius={18} style={{ marginBottom: 8, paddingVertical: 2 }}>
            {rows.map((w) => (
                <Row key={w.id} s={s} w={w} />
            ))}
        </Glass>
    );
}

function Row({ s, w }: { s: OpenSession; w: WatchInfo }) {
    const p = usePalette();
    // A session on a server doesn't say which machine it is: the phone does.
    const what = putOffSignIn(w.label, s.machine.kind === "server" ? s.machine.name : undefined);
    const mark = signInMark(w.id);
    const call = (method: "session.signIn" | "session.stopWatch") =>
        void s.machine.call(method, { id: s.id, watchId: w.id }).catch((e: Error) => say(e.message || "Couldn't reach the machine", "error"));
    return (
        <View style={{ minHeight: 54, flexDirection: "row", alignItems: "center", gap: 12, paddingLeft: 14, paddingRight: 4 }}>
            {mark ? <ProviderIcon id={mark} size={18} /> : <KeyRound size={18} color={p.fg3} strokeWidth={2} />}
            <View style={{ flex: 1 }}>
                <T v="row" weight="500" numberOfLines={1}>
                    {what.name}
                </T>
                <T v="sub" tone="fg3" numberOfLines={1}>
                    {what.on ? `Not signed in on ${what.on}` : "Not signed in"}
                </T>
            </View>
            <Tap
                accessibilityRole="button"
                accessibilityLabel={`Sign in to ${what.name}`}
                haptic
                onPress={() => call("session.signIn")}
                style={{ height: 38, paddingHorizontal: 13, borderRadius: 11, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center" }}
            >
                <T v="small" weight="600">
                    Sign in
                </T>
            </Tap>
            <Tap
                accessibilityRole="button"
                accessibilityLabel={`Dismiss: ${w.label}`}
                onPress={() => call("session.stopWatch")}
                style={{ width: 40, height: 44, alignItems: "center", justifyContent: "center" }}
            >
                <X size={16} color={p.fg3} strokeWidth={2.2} />
            </Tap>
        </View>
    );
}
