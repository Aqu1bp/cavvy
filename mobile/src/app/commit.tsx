// Commit, from the Changes sheet, as the desktop's Commit dialog
// (gui/src/components/CommitDialog.tsx): the branch it goes on (and a word
// when that's the default branch or none, with the choice of a new one), the message, which a small
// model can draft when asked, Commit, and the files that go in, each ticked to
// start with. What git says when it refuses (a hook's output) stays on the
// sheet to read; a commit made closes it.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, View } from "react-native";
import { area, TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { plural } from "../../../gui/src/lib/format";
import { nameOf } from "../../../gui/src/lib/inspector";
import { machineById, openSession, say, splitKey, type OpenSession } from "../state/app";
import type { MachineStatus } from "../state/machine";
import { Store, useStore } from "../state/store";
import { commitUnavailable, fileKey, listing, load, refreshAll, type Row } from "../git/changes";
import { Counts, fileDetail } from "../git/FileRow";
import { Button } from "../ui/Button";
import { Well } from "../ui/Glass";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { font, hairline, radius, usePalette } from "../ui/theme";
import { Check } from "../ui/icons";

const IDLE = new Store<MachineStatus>({ phase: "off", attempt: 0 });
const UNCOMMITTED = { scope: "uncommitted" } as const;

export default function CommitSheet() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const s = useMemo(() => openSession(sessionKey), [sessionKey]);
    useEffect(() => markShown("commit"), []);
    if (!s) {
        return (
            <View>
                <SheetHeader title="Commit changes" />
                <T v="small" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 18 }}>
                    This session's machine isn't connected
                </T>
            </View>
        );
    }
    return <Commit s={s} />;
}

function Commit({ s }: { s: OpenSession }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const machine = machineById(splitKey(s.key).machineId);
    const connected = useStore(machine?.status ?? IDLE, (x) => x.phase === "open");
    const blocked = useStore(s.store, (x) => (x.view ? commitUnavailable(x.view.state, x.view.agents) : undefined));
    const st = useMemo(() => listing(s.key, UNCOMMITTED), [s]);
    const l = useStore(st);
    // Read again on opening: the list may have been left open while git changed.
    const [fresh, setFresh] = useState(false);
    useEffect(() => {
        let live = true;
        void load(s, UNCOMMITTED).then(() => live && setFresh(true));
        return () => {
            live = false;
        };
    }, [s]);
    const a = l.answer;
    // A collapsed folder or a nested repository can't be committed as one file.
    const files = useMemo(() => (a?.files ?? []).filter((f) => f.kind !== "folder" && f.kind !== "repo"), [a]);
    /** Files left out; every other one goes in. */
    const [unpicked, setUnpicked] = useState<ReadonlySet<string>>(() => new Set());
    const chosen = files.filter((f) => !unpicked.has(fileKey(f)));

    // The message is the field's own (the app only reads it); a draft from the model puts a new field in with it.
    const message = useRef("");
    const [field, setField] = useState({ n: 0, text: "" });
    const [hasText, setHasText] = useState(false);
    /** Bumped by each edit to the message or the files: a draft asked for before one is no longer what's there. */
    const revision = useRef(0);
    const [gen, setGen] = useState<{ busy?: boolean; model?: string; error?: string }>({});
    const [committing, setCommitting] = useState(false);
    /** On the default branch, or none: the commit goes on a new branch instead, by this name. */
    const [toNew, setToNew] = useState(false);
    const [newName, setNewName] = useState("");
    const [naming, setNaming] = useState<{ busy?: boolean; error?: string }>({});
    const [error, setError] = useState<string>();
    const live = useRef(true);
    useEffect(
        () => () => {
            live.current = false;
        },
        [],
    );

    const ready = fresh && !l.loading && !l.error && a?.repo === true && chosen.length > 0 && !blocked && connected;
    /** What's chosen, as the machine takes it: names, and handles for names shown redacted. */
    const names = chosen.filter((f) => !f.pathToken).map((f) => f.path);
    const tokens = chosen.flatMap((f) => (f.pathToken ? [f.pathToken] : []));

    const generate = async () => {
        if (!ready || gen.busy || committing) return;
        const version = revision.current;
        setGen({ busy: true });
        try {
            const r = await s.machine.call("session.gitCommitMessage", { id: s.id, paths: names, ...(tokens.length ? { pathTokens: tokens } : {}) });
            if (!live.current) return;
            if (revision.current !== version) return setGen({ error: "The message or files changed while generating. Generate again to replace the draft." });
            message.current = r.message;
            setHasText(!!r.message.trim());
            setField((f) => ({ n: f.n + 1, text: r.message }));
            setGen({ model: r.model });
        } catch (e) {
            if (live.current) setGen({ error: (e as Error).message || "Couldn't write a message" });
        }
    };

    /** A name for the new branch from what it's for: the message's subject, else what the session is about. */
    const suggestName = async () => {
        if (naming.busy) return;
        const v = s.store.get().view;
        const text = message.current.split("\n")[0]!.trim() || v?.state.title || v?.turns.find((t) => t.prompt)?.prompt?.text || "";
        if (!text.trim()) return setNaming({ error: "Write a commit message first." });
        setNaming({ busy: true });
        try {
            const r = await s.machine.call("session.gitBranchName", { id: s.id, text });
            if (!live.current) return;
            setNewName(r.branch);
            setNaming({});
        } catch (e) {
            if (live.current) setNaming({ error: ((e as Error).message || "Couldn't suggest a name").split("\n")[0]!.slice(0, 200) });
        }
    };

    const commit = async () => {
        if (!ready || !message.current.trim() || committing || gen.busy || naming.busy || (branching && !newName.trim())) return;
        setCommitting(true);
        setError(undefined);
        try {
            const head = a?.head;
            const r = await s.machine.call("session.gitCommit", {
                id: s.id,
                paths: names,
                message: message.current,
                expectedHead: head?.branchToken ? { branchToken: head.branchToken, detached: false } : head?.branch ? { branch: head.branch, detached: false } : { sha: head?.sha, detached: true },
                ...(tokens.length ? { pathTokens: tokens } : {}),
                ...(branching ? { newBranch: newName.trim() } : {}),
            });
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
            say(`Committed ${r.hash.slice(0, 7)}${branching ? ` to ${r.branch}` : ""}`);
            if (live.current) router.back();
        } catch (e) {
            if (live.current) setError((e as Error).message || "Couldn't commit");
        } finally {
            // A failed hook can still edit files: every view of the folder reads it again.
            refreshAll(s.key);
            if (live.current) setCommitting(false);
        }
    };

    const toggle = useCallback((f: Row) => {
        revision.current++;
        void Haptics.selectionAsync().catch(() => undefined);
        setUnpicked((old) => {
            const next = new Set(old);
            const k = fileKey(f);
            if (next.has(k)) next.delete(k);
            else next.add(k);
            return next;
        });
    }, []);

    const branch = a?.head?.branch;
    const mainBranch = a?.defaultBase?.replace(/^origin\//, "") ?? (["main", "master"].includes(branch ?? "") ? branch : undefined);
    const warning = !a?.repo ? undefined : !branch ? "This commit won't be on a branch." : branch === mainBranch ? "This is the default branch." : undefined;
    const branching = !!warning && toNew;
    const busy = committing || !!gen.busy || !!naming.busy;

    let body: React.ReactNode;
    if (!a && !connected) body = <Note text={`${machine?.name ?? "Its machine"} isn't connected.`} />;
    else if (!a && l.error) body = <Note text={l.error} />;
    else if (!a) body = <ActivityIndicator color={p.fg3} style={{ padding: 30 }} />;
    else if (!a.repo) body = <Note text={a.reason ?? "This folder is not a Git repository."} />;
    else if (!files.length) body = <Note text="Nothing to commit" />;
    else
        body = (
            <>
                <View style={{ paddingHorizontal: 20, gap: 6, paddingBottom: 12 }}>
                    <T tone="fg3" numberOfLines={1} style={{ fontSize: 14, lineHeight: 19 }}>
                        To{" "}
                        <T mono tone="fg2" style={{ fontSize: 13, lineHeight: 19 }}>
                            {branching ? newName.trim() || "a new branch" : (branch ?? `detached HEAD ${a.head?.sha?.slice(0, 7) ?? ""}`)}
                        </T>
                    </T>
                    {/* Ticked, the field below says where the commit goes. */}
                    {warning && !toNew ? (
                        <T v="small" tone="warn">
                            {warning}
                        </T>
                    ) : null}
                </View>
                {warning ? (
                    <View style={{ paddingBottom: 12, gap: 8 }}>
                        <Tap
                            feedback="fill"
                            accessibilityRole="checkbox"
                            accessibilityLabel="Commit to a new branch"
                            accessibilityState={{ checked: toNew, disabled: committing }}
                            disabled={committing}
                            onPress={() => {
                                void Haptics.selectionAsync().catch(() => undefined);
                                setToNew(!toNew);
                                if (!toNew && !newName) void suggestName();
                            }}
                            style={{ flexDirection: "row", alignItems: "center", gap: 12, marginHorizontal: 8, paddingHorizontal: 12, minHeight: 46, borderRadius: radius.row }}
                        >
                            <Box on={toNew} />
                            <T style={{ flex: 1, fontSize: 15, lineHeight: 20 }}>Commit to a new branch</T>
                        </Tap>
                        {toNew ? (
                            <View style={{ paddingHorizontal: 16, gap: 6 }}>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                                    <TextInput
                                        value={newName}
                                        onChangeText={setNewName}
                                        editable={!committing && !naming.busy}
                                        autoCapitalize="none"
                                        autoCorrect={false}
                                        smartInsertDelete={false}
                                        maxLength={200}
                                        placeholder={naming.busy ? "Suggesting…" : "feature/my-change"}
                                        placeholderTextColor={p.fg3}
                                        accessibilityLabel="New branch name"
                                        style={[area(p), { flex: 1, minHeight: 44, fontFamily: font.mono, fontSize: 14 }]}
                                    />
                                    <Button size="sm" label="Suggest" busy={naming.busy} disabled={committing} onPress={() => void suggestName()} />
                                </View>
                                {naming.error ? (
                                    <T v="meta" tone="danger">
                                        {naming.error}
                                    </T>
                                ) : null}
                            </View>
                        ) : null}
                    </View>
                ) : null}
                <View style={{ paddingHorizontal: 16, gap: 12 }}>
                    <TextInput
                        key={field.n}
                        defaultValue={field.text}
                        onChangeText={(t) => {
                            message.current = t;
                            revision.current++;
                            setHasText(!!t.trim());
                        }}
                        editable={!committing}
                        multiline
                        placeholder="Commit message"
                        placeholderTextColor={p.fg3}
                        accessibilityLabel="Commit message"
                        style={[area(p), { minHeight: 104, maxHeight: 240 }]}
                    />
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                        <Button size="sm" label={gen.busy ? "Generating…" : "Generate message"} busy={gen.busy} disabled={!ready || committing} onPress={() => void generate()} />
                        {gen.model && !gen.error ? (
                            <T v="meta" tone="fg3" numberOfLines={2} style={{ flex: 1 }}>
                                Drafted by {gen.model}.
                            </T>
                        ) : null}
                    </View>
                    {gen.error ? (
                        <T v="meta" tone="fg3" selectable>
                            {gen.error}
                        </T>
                    ) : null}
                    {error ? (
                        <Well>
                            <ScrollView nestedScrollEnabled style={{ maxHeight: 220 }} contentContainerStyle={{ paddingHorizontal: 13, paddingVertical: 12 }}>
                                <T selectable accessibilityRole="alert" style={{ fontFamily: font.mono, fontSize: 12, lineHeight: 19, color: p.danger }}>
                                    {error}
                                </T>
                            </ScrollView>
                        </Well>
                    ) : null}
                    {l.error ? (
                        <T v="meta" tone="danger" selectable>
                            {l.error}
                        </T>
                    ) : null}
                    {blocked ? (
                        <T v="meta" tone="warn">
                            {blocked}
                        </T>
                    ) : !connected ? (
                        <T v="meta" tone="warn">
                            {machine?.name ?? "Its machine"} isn't connected.
                        </T>
                    ) : null}
                    <Button kind="ink" size="lg" label={committing ? "Committing…" : branching ? "Commit to new branch" : "Commit"} busy={committing} disabled={!ready || !hasText || busy || (branching && !newName.trim())} onPress={() => void commit()} />
                </View>
                <T v="label" tone="fg3" accessibilityRole="header" style={{ marginHorizontal: 20, marginTop: 22, marginBottom: 4 }}>
                    Files
                </T>
                <Files files={files} unpicked={unpicked} disabled={committing} onToggle={toggle} />
            </>
        );

    return (
        <ScrollView
            style={{ backgroundColor: p.sheet }}
            stickyHeaderIndices={[0]}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            automaticallyAdjustKeyboardInsets
            contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        >
            <View collapsable={false} style={{ backgroundColor: p.sheet }}>
                <SheetHeader title={a?.repo && chosen.length ? `Commit ${plural(chosen.length, "file")}` : "Commit changes"} />
            </View>
            {body}
        </ScrollView>
    );
}

function Note({ text }: { text: string }) {
    return (
        <T v="small" tone="fg3" selectable style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
            {text}
        </T>
    );
}

const Files = memo(function Files({ files, unpicked, disabled, onToggle }: { files: Row[]; unpicked: ReadonlySet<string>; disabled: boolean; onToggle: (f: Row) => void }) {
    return (
        <View>
            {files.map((f) => (
                <FileChoice key={fileKey(f)} f={f} on={!unpicked.has(fileKey(f))} disabled={disabled} onToggle={onToggle} />
            ))}
        </View>
    );
});

/** A tick box, as the files' are. */
function Box({ on }: { on: boolean }) {
    const p = usePalette();
    return (
        <View style={{ width: 22, height: 22, borderRadius: 7, borderWidth: 1.5, borderColor: on ? p.accent : p.lineStrong, backgroundColor: on ? p.accent : undefined, alignItems: "center", justifyContent: "center" }}>
            {on ? <Check size={14} color={p.scheme === "dark" ? p.base : "#ffffff"} strokeWidth={3} /> : null}
        </View>
    );
}

const FileChoice = memo(function FileChoice({ f, on, disabled, onToggle }: { f: Row; on: boolean; disabled: boolean; onToggle: (f: Row) => void }) {
    const p = usePalette();
    const detail = fileDetail(f);
    return (
        <Tap
            feedback="fill"
            accessibilityRole="checkbox"
            accessibilityLabel={f.from ? `${f.from} → ${f.path}` : f.path}
            accessibilityState={{ checked: on, disabled }}
            disabled={disabled}
            onPress={() => onToggle(f)}
            style={{ flexDirection: "row", alignItems: "center", gap: 12, marginHorizontal: 8, paddingHorizontal: 12, minHeight: 50, paddingVertical: 6, borderRadius: radius.row }}
        >
            <Box on={on} />
            <View style={{ flex: 1, minWidth: 0 }}>
                <T mono weight="600" numberOfLines={1} style={{ fontSize: 14, lineHeight: 19, color: on ? p.fg : p.fg3 }}>
                    {nameOf(f.path)}
                </T>
                {detail ? (
                    <T mono tone="fg3" numberOfLines={1} style={{ fontSize: 12.5, lineHeight: 17 }}>
                        {detail}
                    </T>
                ) : null}
            </View>
            <Counts added={f.added} removed={f.removed} />
        </Tap>
    );
});
