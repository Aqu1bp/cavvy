// A code for another phone to scan, made by the Mac (phones.pair), as its
// desktop Settings → Phone shows it: good for two minutes, once; New code
// makes another. It closes by itself once a phone has paired with it.

import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { Loading } from "../../ui/Loading";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Path, Rect } from "react-native-svg";
import { qrEncode, qrPath } from "../../../../src/util/qr";
import { say } from "../../state/app";
import { configs } from "../../state/registry";
import { errorText, keep, useMachine, useOpen } from "../../settings/data";
import { Button } from "../../ui/Button";
import { markShown } from "../../ui/perf";
import { SheetHeader } from "../../ui/Sheet";
import { T } from "../../ui/Text";
import { usePalette } from "../../ui/theme";

/** How often the Mac is asked whether a phone has paired (phones.changed goes to its windows only). */
const LOOK_MS = 2500;

export default function Pair() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const m = useMachine(id);
    const open = useOpen(m);
    const [code, setCode] = useState<{ url: string; shownAt: number; expiresAt: number }>();
    const [expired, setExpired] = useState(false);
    const [error, setError] = useState<string>();
    const [asking, setAsking] = useState(false);
    const mounted = useRef(true);
    useEffect(() => {
        markShown("pair sheet");
        return () => void (mounted.current = false);
    }, []);
    const ask = async () => {
        if (!m?.open || asking) return;
        setAsking(true);
        setError(undefined);
        try {
            const r = await m.call("phones.pair", {});
            if (!mounted.current) return;
            setExpired(false);
            setCode({ url: r.url, shownAt: Date.now(), expiresAt: r.expiresAt });
        } catch (e) {
            setError(errorText(e));
        } finally {
            setAsking(false);
        }
    };
    useEffect(() => {
        void ask();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [m]);
    // Expired, and paired: each looked for while the code shows.
    useEffect(() => {
        if (!code || !m) return;
        const expiry = setTimeout(() => setExpired(true), Math.max(0, code.expiresAt - Date.now()));
        const look = setInterval(() => {
            m.call("phones.list", {})
                .then(({ phones }) => {
                    keep(`${m.id}|phones`, phones);
                    // Another phone than this one, added or paired again since the code showed.
                    const c = configs.get().find((x) => x.id === m.id);
                    const me = c?.kind === "mac" ? c.phone : undefined;
                    if (!phones.some((x) => x.id !== me && Math.max(x.addedAt, x.lastSeen ?? 0) >= code.shownAt)) return;
                    say("Phone added");
                    router.back();
                })
                .catch(() => undefined);
        }, LOOK_MS);
        return () => {
            clearTimeout(expiry);
            clearInterval(look);
        };
    }, [code, m]);
    const qr = useMemo(() => {
        if (!code) return undefined;
        const matrix = qrEncode(code.url);
        return { path: qrPath(matrix), size: matrix.length + 8 };
    }, [code]);
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title="Add phone" />
            <View style={{ alignItems: "center", paddingHorizontal: 20, gap: 16, paddingTop: 6 }}>
                {!open ? (
                    <T v="sub" tone="fg3">
                        Not connected
                    </T>
                ) : error ? (
                    <T v="sub" tone="danger" selectable>
                        {error}
                    </T>
                ) : !qr ? (
                    <Loading color={p.fg3} style={{ padding: 40 }} />
                ) : (
                    <>
                        <View style={{ width: 240, height: 240, borderRadius: 16, overflow: "hidden", opacity: expired ? 0.25 : 1 }}>
                            <Svg width={240} height={240} viewBox={`0 0 ${qr.size} ${qr.size}`} accessibilityLabel="Pairing code">
                                <Rect width={qr.size} height={qr.size} fill="#fff" />
                                <Path d={qr.path} fill="#000" />
                            </Svg>
                        </View>
                        <T v="body" tone={expired ? "fg3" : "fg"}>
                            {expired ? "Code expired" : "Scan with the other phone's camera."}
                        </T>
                    </>
                )}
                {expired || error ? <Button kind="ink" size="lg" label="New code" busy={asking} onPress={() => void ask()} style={{ alignSelf: "stretch" }} /> : null}
            </View>
        </View>
    );
}
