// Pairing with a Mac: the code its Settings → Phone shows, scanned here (or
// with the phone's own camera, which opens this with the code). The phone
// reaches the Mac over the Wi-Fi, takes only the certificate the code names,
// gives it this phone's SSH public key, and gets its own sign-in back.

import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, Platform, StyleSheet, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Device from "expo-device";
import * as Haptics from "expo-haptics";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { errorCode, Link } from "../../modules/cavvy-link";
import { readCode, type Code } from "../link/codes";
import { savePairedMac } from "../state/registry";
import { Button } from "../ui/Button";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { Mark } from "../ui/Mark";
import { X } from "../ui/icons";

type Step = { at: "scan" } | { at: "confirm"; code: Code } | { at: "pairing"; name: string } | { at: "failed"; message: string };

async function pair(c: Code): Promise<void> {
    const local = await Link.tlsForward("pairing", c.hosts, c.port, c.pin, 10_000);
    try {
        const key = await Link.publicKey();
        const res = await fetch(`http://127.0.0.1:${local}/phone/pair`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: c.code, name: Device.deviceName || Device.modelName || (Platform.OS === "ios" ? "iPhone" : "Android phone"), platform: Platform.OS === "ios" ? "ios" : "android", key }),
        });
        const body = (await res.json().catch(() => ({}))) as { phone?: string; token?: string; mac?: { name?: string }; error?: string };
        if (!res.ok || !body.phone || !body.token) throw Object.assign(new Error(body.error ?? "Your Mac didn't take the code."), { said: true });
        await savePairedMac({ kind: "mac", id: `mac:${body.phone}`, name: body.mac?.name || c.name, hosts: c.hosts, port: c.port, pin: c.pin, phone: body.phone }, body.token);
    } finally {
        void Link.tlsClose("pairing").catch(() => undefined);
    }
}

export default function Pair() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const params = useLocalSearchParams<Record<string, string>>();
    const [perm, ask] = useCameraPermissions();
    const [step, setStep] = useState<Step>({ at: "scan" });
    const busy = useRef(false);

    const go = async (c: Code) => {
        if (busy.current) return;
        busy.current = true;
        void Haptics.selectionAsync().catch(() => undefined);
        setStep({ at: "pairing", name: c.name });
        try {
            await pair(c);
        } catch (e) {
            const code = errorCode(e);
            const message = (e as { said?: boolean }).said
                ? (e as Error).message
                : code === "wrong-certificate"
                  ? "Something else answered at your Mac's address."
                  : code === "local-network"
                    ? "Allow Cavvy on your local network, in Settings → Cavvy."
                    : code === "unreachable" || code === "timeout" || code === "closed"
                      ? `Can't reach ${c.name}. Check that both are on the same Wi-Fi.`
                      : (e as Error).message || "Couldn't pair.";
            setStep({ at: "failed", message });
            busy.current = false;
            return;
        }
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
        // The sessions list is under this screen: it shows the Mac's sessions once this goes.
        if (router.canGoBack()) router.back();
        else router.replace("/");
    };

    // Opened by a link (the phone's camera read the code, or anything else did): asked first, since a link can come
    // from anywhere. A code scanned here is the one the user pointed at.
    useEffect(() => {
        const qs = Object.entries(params)
            .filter(([k]) => ["v", "n", "h", "p", "f", "c"].includes(k))
            .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
            .join("&");
        const c = qs ? readCode(`cavvy://pair?${qs}`) : undefined;
        if (c) setStep({ at: "confirm", code: c });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const camera = step.at === "scan" && !!perm?.granted;
    return (
        <Screen>
            {camera ? (
                <CameraView
                    style={StyleSheet.absoluteFill}
                    facing="back"
                    barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                    onBarcodeScanned={({ data }) => {
                        const c = readCode(data);
                        if (c) void go(c);
                    }}
                />
            ) : null}
            <View style={{ paddingTop: insets.top + 6, paddingHorizontal: 16, flexDirection: "row" }}>
                <Tap accessibilityRole="button" accessibilityLabel="Close" onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))} style={{ width: 46, height: 46, borderRadius: 23, alignItems: "center", justifyContent: "center", backgroundColor: camera ? "rgba(0,0,0,0.4)" : p.ctl, borderWidth: hairline, borderColor: camera ? "rgba(255,255,255,0.2)" : p.ctlStroke }}>
                    <X size={21} color={camera ? "#fff" : p.fg} strokeWidth={2} />
                </Tap>
            </View>
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 28, gap: 20 }}>
                {step.at === "scan" ? (
                    perm?.granted ? (
                        <View style={{ width: 240, height: 240, borderRadius: 24, borderWidth: 2, borderColor: "rgba(255,255,255,0.85)" }} />
                    ) : perm && !perm.canAskAgain ? (
                        <>
                            <T style={[big, { color: p.fg }]}>Camera is off for Cavvy</T>
                            <Button kind="ink" label="Open Settings" onPress={() => void Linking.openSettings()} />
                        </>
                    ) : (
                        <Button kind="ink" size="lg" label="Allow camera" onPress={() => void ask()} />
                    )
                ) : step.at === "confirm" ? (
                    <>
                        <Mark size={40} />
                        <T style={[big, { color: p.fg }]}>Pair with {step.code.name}?</T>
                        <View style={{ flexDirection: "row", gap: 10, alignSelf: "stretch" }}>
                            <Button label="Cancel" onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))} style={{ flex: 1 }} />
                            <Button kind="ink" haptic label="Pair" onPress={() => void go(step.code)} style={{ flex: 1 }} />
                        </View>
                    </>
                ) : step.at === "pairing" ? (
                    <>
                        <ActivityIndicator color={p.fg} />
                        <T v="title">Connecting to {step.name}…</T>
                    </>
                ) : (
                    <>
                        <T style={[big, { color: p.fg }]}>{step.message}</T>
                        <Button kind="ink" label="Scan again" onPress={() => setStep({ at: "scan" })} />
                    </>
                )}
            </View>
            {step.at === "scan" ? (
                <View style={{ paddingBottom: insets.bottom + 28, alignItems: "center" }}>
                    <View style={{ backgroundColor: "rgba(0,0,0,0.5)", borderRadius: 20, paddingHorizontal: 16, paddingVertical: 10 }}>
                        <T v="small" style={{ color: "#fff" }}>
                            In Cavvy on your Mac: Settings → Phone
                        </T>
                    </View>
                </View>
            ) : null}
        </Screen>
    );
}

/** What the screen asks or says: large, as the new session screen's question. */
const big = { fontSize: 24, lineHeight: 30, fontWeight: "700" as const, letterSpacing: -0.4, textAlign: "center" as const };
