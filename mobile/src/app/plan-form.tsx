// What a plan can be made into besides approved here, as the desktop's plan
// dialogs (gui/src/components/PlanDialogs.tsx): saved as a Markdown file in
// Cavvy's home or the project, or carried out in a new worktree with a session
// of its own. The machine checks everything again; its answer shows by the
// field it's about.

import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { IMPLEMENT_MODES, type ImplementMode, type ImplementPlanResult, type PlanInfo } from "@shared/protocol";
import { basename, tildify } from "../../../gui/src/lib/format";
import { keyOf, openSession, say, type OpenSession } from "../state/app";
import { RpcError } from "../state/machine";
import { PlanPending, usePlanInfo } from "../plans/info";
import { goToSession } from "../sessions/SessionRow";
import { Button } from "../ui/Button";
import { Choice } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { font, hairline, radius, usePalette } from "../ui/theme";

/** Making a worktree checks out every file: a big repository takes far longer than a call usually waits. */
const IMPLEMENT_MS = 10 * 60_000;

/** The desktop's words for the modes a plan's new session starts in (PlanDialogs.tsx MODE_CHOICES). */
const MODE_CHOICES: Record<ImplementMode, string> = { acceptEdits: "Auto-accept edits", default: "Ask for edits", auto: "Auto mode" };

/** Which field a machine's refusal is about (gui/src/components/WorktreeDialogs.tsx FIELD_OF). */
const FIELD_OF: Record<string, "branch" | "base"> = {
    invalid_branch: "branch",
    branch_exists: "branch",
    branch_in_use: "branch",
    bad_base: "base",
    bad_folder: "branch",
    bad_location: "branch",
    path_exists: "branch",
    path_outside: "branch",
};

type FormError = { field: "branch" | "base" | "general"; message: string; code?: string; folder?: string };
const errorOf = (e: unknown): FormError => {
    const code = e instanceof RpcError ? e.code : undefined;
    return { field: (code && FIELD_OF[code]) || "general", message: e instanceof Error ? e.message : String(e), code, folder: e instanceof RpcError ? e.folder : undefined };
};

export default function PlanForm() {
    const { key: raw, tool, kind: asked } = useLocalSearchParams<{ key: string; tool?: string; kind?: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const insets = useSafeAreaInsets();
    const [kind, setKind] = useState<"save" | "worktree">(asked === "worktree" ? "worktree" : "save");
    const { info, error, slow } = usePlanInfo(sessionKey, tool);
    const s = openSession(sessionKey);
    useEffect(() => markShown(`plan ${kind} sheet`), [kind]);
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title={kind === "save" ? "Save plan" : "Implement in a new worktree"} />
            {!info || !s ? (
                <PlanPending error={error} slow={slow} />
            ) : kind === "save" ? (
                <SavePlan s={s} info={info} />
            ) : info.git ? (
                <ImplementPlan s={s} info={info} />
            ) : (
                // No repository to make a worktree in: why, and the other way to keep it.
                <View style={{ paddingHorizontal: 20, paddingTop: 4, gap: 14 }}>
                    <T v="sub" tone="fg3">
                        {info.notGit}
                    </T>
                    <Button kind="ink" size="lg" label="Save plan" onPress={() => setKind("save")} />
                </View>
            )}
        </View>
    );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <View style={{ gap: 6 }}>
            <T v="sub" tone="fg3">
                {label}
            </T>
            {children}
        </View>
    );
}

function useInputStyle() {
    const p = usePalette();
    return {
        color: p.fg,
        fontSize: 15,
        fontFamily: font.mono,
        paddingHorizontal: 14,
        height: 48,
        borderRadius: radius.control,
        backgroundColor: p.base,
        borderWidth: hairline,
        borderColor: p.lineStrong,
    };
}

function SavePlan({ s, info }: { s: OpenSession; info: PlanInfo }) {
    const input = useInputStyle();
    const home = s.machine.hello?.homeDir;
    const inHome = info.savePath.replace(/\/[^/]+$/, "");
    const inProject = `${info.cwd.replace(/\/+$/, "")}/plans`;
    const [where, setWhere] = useState<"home" | "project">("home");
    const name = useRef(basename(info.savePath));
    const [empty, setEmpty] = useState(!name.current.trim());
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    /** The file named exists: Save becomes Replace, for exactly that path. */
    const [exists, setExists] = useState<string>();
    const target = () => {
        const n = name.current.trim();
        return `${where === "home" ? inHome : inProject}/${/\.md$/i.test(n) ? n : `${n}.md`}`;
    };
    const pick = (w: "home" | "project") => {
        setWhere(w);
        setExists(undefined);
        setError(undefined);
    };
    const save = async () => {
        if (busy || !name.current.trim()) return;
        const path = target();
        const replace = exists === path;
        setError(undefined);
        setBusy(true);
        try {
            const r = await s.machine.call("session.savePlan", { id: s.id, toolId: info.id, path, replace });
            router.back();
            say("Saved the plan", "info", { label: "Copy path", run: async () => void (await Clipboard.setStringAsync(r.path)) });
        } catch (e) {
            if (e instanceof RpcError && e.code === "file_exists") setExists(path);
            else setError((e as Error).message || "Couldn't save the plan");
            setBusy(false);
        }
    };
    return (
        <View>
            <Choice label="Cavvy home" detail={tildify(inHome, home)} on={where === "home"} onPress={() => pick("home")} />
            <Choice label="This project" detail={tildify(inProject, home)} on={where === "project"} onPress={() => pick("project")} />
            <View style={{ paddingHorizontal: 20, paddingTop: 12, gap: 12 }}>
                <TextInput
                    defaultValue={name.current}
                    onChangeText={(v) => {
                        name.current = v;
                        setEmpty(!v.trim());
                        setExists(undefined);
                        setError(undefined);
                    }}
                    editable={!busy}
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="done"
                    onSubmitEditing={() => void save()}
                    accessibilityLabel="File name"
                    style={input}
                />
                {exists ? (
                    <T v="small" tone="warn">
                        {tildify(exists, home)} already exists. Replace it?
                    </T>
                ) : null}
                {error ? (
                    <T v="small" tone="danger">
                        {error}
                    </T>
                ) : null}
                <Button kind={exists ? "danger" : "ink"} size="lg" label={exists ? "Replace" : "Save"} busy={busy} disabled={empty} onPress={() => void save()} />
            </View>
        </View>
    );
}

function ImplementPlan({ s, info }: { s: OpenSession; info: PlanInfo }) {
    const input = useInputStyle();
    const git = info.git!;
    const home = s.machine.hello?.homeDir;
    const branch = useRef(git.branch);
    const base = useRef(git.base);
    const [folder, setFolder] = useState(git.branch.trim().replaceAll("/", "-"));
    const [mode, setMode] = useState<ImplementMode>(info.mode);
    const [error, setError] = useState<FormError>();
    /** The worktree was made but its session didn't start: it's kept, and starting again uses it. */
    const [made, setMade] = useState<ImplementPlanResult>();
    const [busy, setBusy] = useState(false);
    const mounted = useRef(true);
    useEffect(
        () => () => {
            mounted.current = false;
        },
        [],
    );
    const target = made?.path ?? `${git.main}/.claude/worktrees/${folder}`;
    const errorFor = (f: FormError["field"]) => (error?.field === f ? error.message : undefined);
    const trustFirst = error?.code === "needs_trust" ? (error.folder ?? info.cwd) : made?.failed?.code === "needs_trust" ? (made.failed.folder ?? info.cwd) : undefined;

    /** `trust`: a folder the user just agreed to trust, trusted first. */
    const start = async (trust?: string) => {
        if (busy) return;
        const b = branch.current.trim();
        if (!b) return setError({ field: "branch", message: "Enter a branch name." });
        setError(undefined);
        setBusy(true);
        try {
            if (trust) await s.machine.call("projects.trust", { path: trust, trust: true });
            const r = await s.machine.call(
                "session.implementPlan",
                { id: s.id, toolId: info.id, branch: made?.branch ?? b, base: base.current.trim() || undefined, mode, resume: made?.path },
                IMPLEMENT_MS,
            );
            if (r.failed || !r.sessionId) {
                if (mounted.current) {
                    setMade(r);
                    setBusy(false);
                } else say(r.failed?.message ?? "Couldn't start the session", "error");
                return;
            }
            const key = keyOf(s.machine.id, r.sessionId);
            if (mounted.current) {
                router.back();
                goToSession(key);
                say(`Implementing on ${r.branch}`);
            } else say(`Implementing on ${r.branch}`, "info", { label: "Open", run: () => goToSession(key) });
        } catch (e) {
            if (!mounted.current) return say((e as Error).message || "Couldn't make the worktree", "error");
            setError(errorOf(e));
            setBusy(false);
        }
    };

    const failed = made?.failed;
    const label = made?.sessionId ? "Open the session" : trustFirst ? "Trust and continue" : made ? "Start the session" : "Create and start";
    const act = () => {
        if (made?.sessionId) {
            const key = keyOf(s.machine.id, made.sessionId);
            router.back();
            return goToSession(key);
        }
        void start(trustFirst);
    };
    return (
        <View>
            <View style={{ paddingHorizontal: 20, paddingTop: 4, gap: 16 }}>
                <Field label="Branch name">
                    <TextInput
                        defaultValue={git.branch}
                        onChangeText={(v) => {
                            branch.current = v;
                            setFolder(v.trim().replaceAll("/", "-"));
                            if (error?.field !== "general") setError(undefined);
                        }}
                        editable={!busy && !made}
                        autoCapitalize="none"
                        autoCorrect={false}
                        accessibilityLabel="Branch name"
                        style={input}
                    />
                    <T v="meta" tone="fg3" mono numberOfLines={2}>
                        {tildify(target, home)}
                    </T>
                    {errorFor("branch") ? (
                        <T v="small" tone="danger">
                            {errorFor("branch")}
                        </T>
                    ) : null}
                </Field>
                <Field label="Base">
                    <TextInput
                        defaultValue={git.base}
                        onChangeText={(v) => {
                            base.current = v;
                            if (error?.field === "base") setError(undefined);
                        }}
                        editable={!busy && !made}
                        placeholder="HEAD"
                        autoCapitalize="none"
                        autoCorrect={false}
                        accessibilityLabel="Base"
                        style={input}
                    />
                    <T v="meta" tone="fg3">
                        Uncommitted changes in {tildify(info.cwd, home)} don't come along.
                    </T>
                    {errorFor("base") ? (
                        <T v="small" tone="danger">
                            {errorFor("base")}
                        </T>
                    ) : null}
                </Field>
            </View>
            <T v="label" tone="fg3" style={{ paddingHorizontal: 20, paddingTop: 16, paddingBottom: 2 }}>
                The new session
            </T>
            {IMPLEMENT_MODES.map((m) => (
                <Choice key={m} label={MODE_CHOICES[m]} on={mode === m} onPress={() => !busy && !made && setMode(m)} />
            ))}
            <View style={{ paddingHorizontal: 20, paddingTop: 10, gap: 10 }}>
                {info.pending && !made ? (
                    <T v="meta" tone="fg3">
                        This session stops here, still in plan mode.
                    </T>
                ) : null}
                {made && failed ? (
                    <T v="small" tone="warn">
                        Created worktree {tildify(made.path, home)} on branch {made.branch}, but {made.sessionId ? "its session didn't get the plan" : "the session couldn't start"}: {failed.message}
                    </T>
                ) : null}
                {errorFor("general") ? (
                    <T v="small" tone="danger">
                        {errorFor("general")}
                    </T>
                ) : null}
                <Button kind="ink" size="lg" label={label} busy={busy} onPress={act} />
                {busy ? (
                    <T v="meta" tone="fg3">
                        Checking out files; a big repository takes a while…
                    </T>
                ) : null}
            </View>
        </View>
    );
}
