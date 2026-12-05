// Adding a server, through the Mac, as the desktop's Add a server does: its
// name and address, its key when it's new to the Mac, the one-time copy of
// the Mac's setup, and what it lacks. The Mac puts this phone's key there too,
// and tells the phone (phone.servers), which then reaches it by itself.

import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { Loading } from "../../ui/Loading";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AddResult, ServerProblem, UnknownHost } from "@shared/protocol";
import { errorText, keep, useMachine, useOpen } from "../../settings/data";
import { Field } from "../../settings/kit";
import { checkLines, LONG_MS } from "../../settings/servers";
import { Button } from "../../ui/Button";
import { markShown } from "../../ui/perf";
import { SheetHeader } from "../../ui/Sheet";
import { T } from "../../ui/Text";
import { usePalette } from "../../ui/theme";

type Step =
    | { at: "form" }
    | { at: "working"; text: string; percent?: number }
    | { at: "trust"; unknown: UnknownHost }
    | { at: "copy"; name: string; note?: string; what: string; left?: string }
    | { at: "done"; name: string; note?: string; copied?: string; left?: string; lines?: string[] }
    | { at: "failed"; problem: ServerProblem };

export default function AddServer() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const m = useMachine(id);
    const open = useOpen(m);
    const [step, setStep] = useState<Step>({ at: "form" });
    const form = useRef({ name: "", destination: "", identity: "" });
    const [ready, setReady] = useState(false);
    const navigation = useNavigation();
    useEffect(() => markShown("add server"), []);
    // Not put away while it's being added: what comes next (its key to trust, the copy) would be asked of nobody.
    useEffect(() => navigation.setOptions({ gestureEnabled: step.at !== "working" }), [navigation, step.at]);
    // What it's doing, as the Mac says it.
    useEffect(
        () =>
            m?.on((e) => {
                if (e.type === "servers.progress" && e.name === form.current.name.trim()) setStep((s) => (s.at === "working" ? { at: "working", text: e.text, percent: e.percent } : s));
            }),
        [m],
    );
    if (!m || !open)
        return (
            <View style={{ paddingBottom: insets.bottom + 12 }}>
                <SheetHeader title="Add a server" />
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20 }}>
                    Connect to your Mac to add servers
                </T>
            </View>
        );
    const draft = () => ({ name: form.current.name.trim(), destination: form.current.destination.trim(), ...(form.current.identity.trim() ? { identityFile: form.current.identity.trim() } : {}) });
    const listAgain = () =>
        m
            .call("servers.list", {})
            .then((r) => keep(`${m.id}|servers`, r.servers))
            .catch(() => undefined);
    /** What the copy leaves on the Mac, said so nobody looks for it there. */
    const notCopied = (left?: string) => (left ? `Not copied, since they could hold a key: ${left}.` : undefined);
    const finish = async (r: Extract<AddResult, { status: "added" }>, copied?: string) => {
        void listAgain();
        let lines: string[] | undefined;
        try {
            lines = checkLines(r.name, await m.call("servers.check", { name: r.name }, 60_000));
        } catch {
            lines = undefined;
        }
        setStep({ at: "done", name: r.name, note: r.note, copied, left: notCopied(r.left), lines });
    };
    const add = async (trust?: string[]) => {
        setStep({ at: "working", text: "Connecting…" });
        try {
            const r = await m.call("servers.add", { ...draft(), ...(trust ? { trust } : {}) }, LONG_MS);
            if (r.status === "unknown-host") setStep({ at: "trust", unknown: r.unknown });
            else if (r.status === "failed") setStep({ at: "failed", problem: r.problem });
            else if (r.copy) setStep({ at: "copy", name: r.name, note: r.note, what: r.copy.what, left: r.left });
            else await finish(r);
        } catch (e) {
            setStep({ at: "failed", problem: { message: errorText(e) } });
        }
    };
    const copy = async (yes: boolean) => {
        if (step.at !== "copy") return;
        const added = { status: "added" as const, name: step.name, note: step.note, left: step.left };
        if (!yes) return finish(added);
        setStep({ at: "working", text: "Copying…" });
        try {
            const r = await m.call("servers.copy", { name: step.name }, LONG_MS);
            await finish(added, r.took ? `Copied your ${r.took}.` : `${step.name} already had them.`);
        } catch (e) {
            // The copy is an extra: the server is added either way.
            await finish(added, errorText(e));
        }
    };
    const name = form.current.name.trim();
    const pad = { paddingHorizontal: 20, gap: 14 } as const;
    const lines = (list: (string | undefined)[]) =>
        list.filter(Boolean).map((l, i) => (
            <T key={i} v="sub" tone="fg2" selectable>
                {l}
            </T>
        ));
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            {step.at === "form" ? (
                <>
                    <SheetHeader title="Add a server" />
                    <View style={pad}>
                        <Field
                            autoFocus
                            placeholder="Name"
                            accessibilityLabel="Name"
                            returnKeyType="next"
                            defaultValue={form.current.name}
                            onChangeText={(t) => {
                                form.current.name = t;
                                setReady(!!t.trim() && !!form.current.destination.trim());
                            }}
                        />
                        <Field
                            placeholder="user@host"
                            accessibilityLabel="Address"
                            keyboardType="url"
                            returnKeyType="next"
                            defaultValue={form.current.destination}
                            onChangeText={(t) => {
                                form.current.destination = t;
                                setReady(!!t.trim() && !!form.current.name.trim());
                            }}
                        />
                        <Field
                            placeholder="SSH key file (optional)"
                            accessibilityLabel="SSH key file"
                            returnKeyType="go"
                            defaultValue={form.current.identity}
                            onChangeText={(t) => (form.current.identity = t)}
                            onSubmitEditing={() => ready && void add()}
                        />
                        <Button kind="ink" size="lg" label="Add" disabled={!ready} onPress={() => void add()} />
                    </View>
                </>
            ) : step.at === "working" ? (
                <>
                    <SheetHeader title={`Adding ${name}`} />
                    <View style={[pad, { flexDirection: "row", alignItems: "center", paddingVertical: 12 }]}>
                        <Loading color={p.fg3} />
                        <T v="sub" tone="fg2" style={{ flex: 1 }}>
                            {step.text}
                            {step.percent !== undefined ? ` ${step.percent}%` : ""}
                        </T>
                    </View>
                </>
            ) : step.at === "trust" ? (
                <>
                    <SheetHeader title={`Trust ${step.unknown.host}?`} />
                    <View style={pad}>
                        {step.unknown.fingerprints.map((f) => (
                            <T key={f} v="meta" mono tone="fg2" selectable>
                                {f}
                            </T>
                        ))}
                        <Button kind="ink" size="lg" label="Trust" onPress={() => void add(step.unknown.fingerprints)} />
                        <Button kind="quiet" label="Cancel" onPress={() => setStep({ at: "form" })} />
                    </View>
                </>
            ) : step.at === "copy" ? (
                <>
                    <SheetHeader title={`Copy your ${step.what} to ${step.name}?`} />
                    <View style={pad}>
                        <T v="sub" tone="fg3">
                            Keys, and what reads like one, stay on your Mac.
                        </T>
                        <Button kind="ink" size="lg" label="Copy" onPress={() => void copy(true)} />
                        <Button kind="quiet" label="Skip" onPress={() => void copy(false)} />
                    </View>
                </>
            ) : step.at === "done" ? (
                <>
                    <SheetHeader title={`${step.name} is ready`} />
                    <View style={pad}>
                        {lines([step.note, step.copied, step.left, ...(step.lines ?? [])])}
                        <Button kind="ink" size="lg" label="Done" onPress={() => router.back()} />
                    </View>
                </>
            ) : (
                <>
                    <SheetHeader title={`Couldn't add ${name || "the server"}`} />
                    <View style={pad}>
                        <T v="sub" tone="danger" selectable>
                            {step.problem.message}
                        </T>
                        {step.problem.detail ? (
                            <T v="meta" tone="fg3" selectable>
                                {step.problem.detail}
                            </T>
                        ) : null}
                        {step.problem.fix ? (
                            <T v="meta" mono tone="fg2" selectable>
                                {step.problem.fix}
                            </T>
                        ) : null}
                        <Button kind="ink" size="lg" label="Back" onPress={() => setStep({ at: "form" })} />
                    </View>
                </>
            )}
        </View>
    );
}
