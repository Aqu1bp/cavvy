// A new worktree for a new session, from its folder sheet, as the desktop's
// New worktree dialog (gui/src/components/WorktreeDialogs.tsx): a new branch,
// from the folder's (or another base), checked out in a folder of its own in
// the repository's .claude/worktrees. The new session then starts there.
// What git refuses is said under the field it's about.

import { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import type { SetupInfo } from "@shared/protocol";
import { machineById, say } from "../state/app";
import { draft } from "../state/draft";
import { RpcError } from "../state/machine";
import { useStore } from "../state/store";
import { Button } from "../ui/Button";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { font, hairline, radius, usePalette } from "../ui/theme";

type Field = "branch" | "base" | "general";

/** Which field the machine's refusal is about (the desktop's FIELD_OF; where it goes is the machine's choice here). */
const FIELD_OF: Record<string, Field> = {
    invalid_branch: "branch",
    branch_exists: "branch",
    branch_in_use: "branch",
    bad_base: "base",
};

const folderName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

export default function NewWorktree() {
    const { cwd = "", main = "", base: from = "" } = useLocalSearchParams<{ cwd: string; main: string; base?: string }>();
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const machineId = useStore(draft, (d) => d.machineId);
    const machine = machineById(machineId ?? "");
    const branch = useRef("");
    const base = useRef(from);
    const [named, setNamed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<{ field: Field; message: string }>();
    const [setup, setSetup] = useState<SetupInfo>();
    useEffect(() => markShown("new worktree"), []);
    // The project's setup script, which the desktop types into a terminal there: the phone has none to run it in.
    useEffect(() => {
        if (!machine || !main) return;
        machine
            .call("scripts.setupInfo", { cwd: main })
            .then(setSetup)
            .catch(() => undefined);
    }, [machine, main]);

    /** `trust`: a folder the user just agreed to trust (the repository's own Git config can run commands on checkout), trusted first. */
    const create = async (trust?: string) => {
        if (!machine || busy) return;
        const b = branch.current.trim();
        if (!b) return setError({ field: "branch", message: "Enter a branch name." });
        setError(undefined);
        setBusy(true);
        try {
            if (trust) await machine.call("projects.trust", { path: trust, trust: true });
            const made = await machine.call("projects.createWorktree", { path: cwd, branch: b, ...(base.current.trim() ? { base: base.current.trim() } : {}) });
            draft.set((x) => ({
                ...x,
                cwd: made.path,
                // Made to work in: no worktree of its own on top.
                direct: made.path,
                projects: [
                    { path: made.path, name: folderName(main || made.path), exists: true, trusted: false, needsTrust: [], git: true, branch: made.branch },
                    ...(x.projects ?? []).filter((r) => r.path !== made.path),
                ],
            }));
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
            say(`Created worktree ${made.branch}`);
            router.back();
        } catch (e) {
            setBusy(false);
            if (e instanceof RpcError && e.code === "needs_trust") {
                const folder = e.folder ?? cwd;
                Alert.alert(`Trust ${folderName(folder)}?`, "Its settings can run commands on this machine.", [
                    { text: "Cancel", style: "cancel" },
                    { text: "Trust and create", onPress: () => void create(folder) },
                ]);
                return;
            }
            const code = e instanceof RpcError ? e.code : undefined;
            setError({ field: (code && FIELD_OF[code]) || "general", message: (e as Error).message || "Couldn't create the worktree" });
            return;
        }
        setBusy(false);
    };

    const input = {
        color: p.fg,
        fontSize: 16,
        fontFamily: font.mono,
        paddingHorizontal: 14,
        height: 48,
        borderRadius: radius.control,
        backgroundColor: p.base,
        borderWidth: hairline,
        borderColor: p.lineStrong,
    } as const;
    const below = (f: Field) =>
        error?.field === f ? (
            <T v="meta" tone="danger" selectable style={{ paddingHorizontal: 6 }}>
                {error.message}
            </T>
        ) : null;
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title="New worktree" />
            <View style={{ paddingHorizontal: 20, paddingTop: 4, gap: 14 }}>
                {!machine ? (
                    <T v="small" tone="fg3">
                        No machine chosen
                    </T>
                ) : null}
                <View style={{ gap: 6 }}>
                    <T v="meta" tone="fg3" style={{ paddingHorizontal: 6 }}>
                        Branch name
                    </T>
                    <TextInput
                        onChangeText={(t) => {
                            branch.current = t;
                            if (!!t.trim() !== named) setNamed(!!t.trim());
                        }}
                        autoFocus
                        editable={!busy}
                        autoCapitalize="none"
                        autoCorrect={false}
                        spellCheck={false}
                        maxLength={200}
                        placeholder="feature/my-change"
                        placeholderTextColor={p.fg3}
                        returnKeyType="go"
                        onSubmitEditing={() => void create()}
                        accessibilityLabel="Branch name"
                        style={input}
                    />
                    {below("branch")}
                </View>
                <View style={{ gap: 6 }}>
                    <T v="meta" tone="fg3" style={{ paddingHorizontal: 6 }}>
                        Base
                    </T>
                    <TextInput
                        defaultValue={from}
                        onChangeText={(t) => {
                            base.current = t;
                        }}
                        editable={!busy}
                        autoCapitalize="none"
                        autoCorrect={false}
                        spellCheck={false}
                        maxLength={200}
                        placeholder="HEAD"
                        placeholderTextColor={p.fg3}
                        accessibilityLabel="Base"
                        style={input}
                    />
                    {below("base")}
                </View>
                {setup?.script ? (
                    <T v="meta" tone="fg3" style={{ paddingHorizontal: 6 }}>
                        Its setup script, “{setup.script.name}”, doesn't run from the phone.
                    </T>
                ) : null}
                {below("general")}
                <Button kind="ink" size="lg" label="Create" busy={busy} disabled={!machine || !named || busy} onPress={() => void create()} />
                {busy ? (
                    <T v="meta" tone="fg3" style={{ textAlign: "center" }}>
                        Checking out files…
                    </T>
                ) : null}
            </View>
        </View>
    );
}
