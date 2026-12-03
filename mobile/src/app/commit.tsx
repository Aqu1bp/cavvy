// Commit, from the Changes sheet, as the desktop's Commit dialog
// (gui/src/components/CommitDialog.tsx): the branch it goes on (and a word
// when that's the main branch or no branch at all), the message, which a small
// model can draft when asked, Commit, and the files that go in, each ticked to
// start with. What git says when it refuses (a hook's output) stays on the
// sheet to read; a commit made closes it.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, View } from "react-native";
import { TextInput } from "../ui/Input";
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
import { Circle, CircleCheck } from "../ui/icons";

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
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 18 }}>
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

    const commit = async () => {
        if (!ready || !message.current.trim() || committing || gen.busy) return;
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
            });
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
            say(`Committed ${r.hash.slice(0, 7)}`);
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
    const warning = !a?.repo ? undefined : !branch ? "Detached HEAD: this commit will not belong to a branch." : branch === mainBranch ? "You're committing straight to the main branch." : undefined;
    const busy = committing || !!gen.busy;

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
                    <T v="sub" tone="fg3" numberOfLines={1}>
                        On{" "}
                        <T v="sub" mono tone="fg2">
                            {branch ?? `detached HEAD ${a.head?.sha?.slice(0, 7) ?? ""}`}
                        </T>
                    </T>
                    {warning ? (
                        <T v="sub" tone="warn">
                            {warning}
                        </T>
                    ) : null}
                </View>
                <View style={{ paddingHorizontal: 16, gap: 10 }}>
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
                        placeholderTextColor={p.fg4}
                        accessibilityLabel="Commit message"
                        style={{
                            color: p.fg,
                            fontSize: 16,
                            lineHeight: 22,
                            minHeight: 116,
                            maxHeight: 240,
                            paddingHorizontal: 14,
                            paddingTop: 12,
                            paddingBottom: 12,
                            borderRadius: radius.row + 6,
                            backgroundColor: p.sheet2,
                            borderWidth: hairline,
                            borderColor: p.lineStrong,
                            textAlignVertical: "top",
                        }}
                    />
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                        <Button label={gen.busy ? "Generating…" : "Generate message"} busy={gen.busy} disabled={!ready || committing} onPress={() => void generate()} />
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
                            <ScrollView nestedScrollEnabled style={{ maxHeight: 220 }} contentContainerStyle={{ padding: 12 }}>
                                <T selectable accessibilityRole="alert" style={{ fontFamily: font.mono, fontSize: 12.5, lineHeight: 18, color: p.danger }}>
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
                    <Button kind="ink" size="lg" label={committing ? "Committing…" : "Commit"} busy={committing} disabled={!ready || !hasText || busy} onPress={() => void commit()} />
                </View>
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingTop: 22, paddingBottom: 4 }}>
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
        <T v="sub" tone="fg3" selectable style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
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
            style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, minHeight: 56, paddingVertical: 8 }}
        >
            {on ? <CircleCheck size={22} color={p.fg} strokeWidth={1.9} /> : <Circle size={22} color={p.fg4} strokeWidth={1.9} />}
            <View style={{ flex: 1, gap: 1 }}>
                <T v="row" numberOfLines={1} tone={on ? "fg" : "fg3"}>
                    {nameOf(f.path)}
                </T>
                {detail ? (
                    <T v="meta" tone="fg3" numberOfLines={1}>
                        {detail}
                    </T>
                ) : null}
            </View>
            <Counts added={f.added} removed={f.removed} />
        </Tap>
    );
});
