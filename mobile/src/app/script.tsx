// A script to add or change, as the desktop's dialog has it (ProjectScripts.tsx ScriptDialog): its name, the command
// typed into the terminal, an icon, and whether it runs in each worktree made from Cavvy. The machine checks it all:
// what it says is wrong shows over the button.

import { useEffect, useRef, useState } from "react";
import { Switch, View } from "react-native";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SCRIPT_ICONS, SCRIPT_LIMITS, type ScriptIcon } from "@shared/protocol";
import { openSession, type LiveSession, type OpenSession } from "../state/app";
import { Store, useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { Button } from "../ui/Button";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { font, hairline, radius, usePalette } from "../ui/theme";
import { Line } from "../work/Rows";
import { GLYPHS, listKey, loadScripts, scriptLists } from "../work/scripts";

const EMPTY = new Store<LiveSession>({ loading: true });

export default function ScriptSheet() {
    const { key: raw, id } = useLocalSearchParams<{ key: string; id?: string }>();
    const insets = useSafeAreaInsets();
    const s = openSession(decodeURIComponent(raw ?? ""));
    const cwd = useStore(s?.store ?? EMPTY, (x) => x.view?.state.cwd);
    useEffect(() => markShown("script sheet"), []);
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title={id ? "Edit script" : "Add script"} />
            {s && cwd ? <Editor s={s} cwd={cwd} id={id} /> : s ? null : <Line text="This session's machine isn't connected" />}
        </View>
    );
}

function Label({ text }: { text: string }) {
    return (
        <T v="sub" tone="fg3" style={{ marginBottom: -6 }}>
            {text}
        </T>
    );
}

function Editor({ s, cwd, id }: { s: OpenSession; cwd: string; id?: string }) {
    const p = usePalette();
    const m = s.machine;
    const online = usePhase(m) === "open";
    const list = useStore(scriptLists, (all) => all[listKey(m, cwd)]);
    const script = id ? list?.scripts.find((x) => x.id === id) : undefined;
    const name = useRef(script?.name ?? "");
    const command = useRef(script?.command ?? "");
    const [ready, setReady] = useState(!!script);
    const [icon, setIcon] = useState<ScriptIcon | undefined>(script?.icon);
    const [setup, setSetup] = useState(script?.runOnWorktreeCreate === true);
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    /** The project's setup script now, which this one would take over from. */
    const replaced = list?.scripts.find((x) => x.runOnWorktreeCreate && x.id !== id);
    const check = () => setReady(!!name.current.trim() && !!command.current.trim());
    if (id && !script) return <Line text="This script was deleted" />;
    const save = async () => {
        if (!name.current.trim() || !command.current.trim() || busy) return;
        setBusy(true);
        setError(undefined);
        try {
            await m.call("scripts.save", { cwd, id, name: name.current, command: command.current, icon: icon ?? null, runOnWorktreeCreate: setup });
            void loadScripts(m, cwd).catch(() => undefined);
            router.back();
        } catch (e) {
            setError((e as Error).message || "Couldn't save it");
            setBusy(false);
        }
    };
    const field = { color: p.fg, fontSize: 17, paddingHorizontal: 16, height: 50, borderRadius: radius.control, backgroundColor: p.sheet2, borderWidth: hairline, borderColor: p.lineStrong };
    return (
        <View style={{ paddingHorizontal: 20, paddingTop: 4, gap: 14 }}>
            <Label text="Name" />
            <TextInput
                defaultValue={name.current}
                onChangeText={(t) => {
                    name.current = t;
                    check();
                }}
                autoFocus={!id}
                maxLength={SCRIPT_LIMITS.name}
                placeholder="dev"
                placeholderTextColor={p.fg4}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="next"
                accessibilityLabel="Name"
                style={field}
            />
            <Label text="Command" />
            <TextInput
                defaultValue={command.current}
                onChangeText={(t) => {
                    command.current = t;
                    check();
                }}
                maxLength={SCRIPT_LIMITS.command}
                placeholder="bun run dev"
                placeholderTextColor={p.fg4}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                returnKeyType="done"
                onSubmitEditing={() => void save()}
                accessibilityLabel="Command"
                style={[field, { fontFamily: font.mono, fontSize: 15 }]}
            />
            <Label text="Icon" />
            <View style={{ flexDirection: "row", justifyContent: "space-between" }} accessibilityRole="radiogroup">
                {SCRIPT_ICONS.map((g) => {
                    const I = GLYPHS[g].icon;
                    const on = icon === g;
                    return (
                        <Tap
                            key={g}
                            accessibilityRole="radio"
                            accessibilityLabel={GLYPHS[g].label}
                            accessibilityState={{ selected: on }}
                            onPress={() => setIcon(on ? undefined : g)}
                            style={{ width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center", backgroundColor: on ? p.ink : p.sheet2 }}
                        >
                            <I size={20} color={on ? p.inkFg : p.fg2} strokeWidth={1.9} />
                        </Tap>
                    );
                })}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44 }}>
                <T v="row" style={{ flex: 1 }}>
                    Run when a worktree is created
                </T>
                <Switch style={{ alignSelf: "center" }} value={setup} onValueChange={setSetup} accessibilityLabel="Run when a worktree is created" />
            </View>
            {setup && replaced ? (
                <T v="sub" tone="fg3" style={{ marginTop: -8 }}>
                    {`Replaces “${replaced.name}”`}
                </T>
            ) : null}
            {error ? (
                <T v="sub" tone="danger" accessibilityRole="alert">
                    {error}
                </T>
            ) : null}
            {!online ? <T v="sub" tone="warn">{`${m.name} isn't connected`}</T> : null}
            <Button kind="ink" size="lg" label={id ? "Save" : "Add script"} busy={busy} disabled={!ready || !online} onPress={() => void save()} />
        </View>
    );
}
