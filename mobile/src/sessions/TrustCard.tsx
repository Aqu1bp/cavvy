// A folder whose settings can run commands, on a machine that hasn't been told
// to trust it: asked before a session there opens, as the desktop's Home asks.
// Trusting it turns those settings on; opening it without them leaves them off
// for this run of Cavvy there.

import { useEffect, useState } from "react";
import { View } from "react-native";
import { basename } from "../../../gui/src/lib/format";
import type { Machine } from "../state/machine";
import { usePhase } from "./MachinesPill";
import { Button } from "../ui/Button";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";
import { ShieldAlert } from "../ui/icons";

/** The settings the machine's message names ("… has configuration (.cavvy/settings.json, .claude/) that …"). */
export function namedSettings(message?: string): string[] {
    const m = /has configuration \(([^)]*)\)/.exec(message ?? "");
    return m?.[1] ? m[1].split(",").map((x) => x.trim()).filter(Boolean) : [];
}

export function TrustCard({ machine, path, message, onDone }: { machine: Machine; path: string; message?: string; onDone: (trusted: boolean) => void }) {
    const p = usePalette();
    const [found, setFound] = useState(() => namedSettings(message));
    const [busy, setBusy] = useState<"yes" | "no" | undefined>();
    const [failed, setFailed] = useState<string | undefined>();
    const phase = usePhase(machine);
    // Said while the machine was away: not so once it's back.
    useEffect(() => {
        if (phase === "open") setFailed(undefined);
    }, [phase]);
    useEffect(() => {
        if (found.length) return;
        machine
            .call("projects.inspect", { path })
            .then((info) => setFound(info.needsTrust ?? []))
            .catch(() => undefined);
    }, [machine, path]);
    const decide = async (trust: boolean) => {
        setBusy(trust ? "yes" : "no");
        setFailed(undefined);
        try {
            await machine.call("projects.trust", { path, trust });
            onDone(trust);
        } catch (e) {
            setFailed((e as Error).message || "Couldn't reach the machine.");
        } finally {
            setBusy(undefined);
        }
    };
    return (
        <View accessibilityRole="summary" accessibilityLabel="Trust this folder" style={{ gap: 14, paddingHorizontal: 28, alignItems: "center" }}>
            <ShieldAlert size={30} color={p.warn} strokeWidth={1.8} />
            <T v="title" style={{ textAlign: "center" }} accessibilityRole="header">
                Do you trust this folder?
            </T>
            <T v="sub" tone="fg2" style={{ textAlign: "center" }}>
                <T v="sub" weight="600">
                    {basename(path) || path}
                </T>
                {found.length ? ` has settings (${found.join(", ")}) that can run commands on ${machine.name}.` : ` has settings that can run commands on ${machine.name}.`}
            </T>
            {failed ? (
                <T v="meta" tone="danger" style={{ textAlign: "center" }}>
                    {failed}
                </T>
            ) : null}
            <View style={{ alignSelf: "stretch", gap: 10, marginTop: 4 }}>
                <Button kind="ink" size="lg" label="Trust this folder" busy={busy === "yes"} disabled={!!busy} onPress={() => void decide(true)} />
                <Button kind="quiet" label="Open without them" busy={busy === "no"} disabled={!!busy} onPress={() => void decide(false)} />
            </View>
        </View>
    );
}
