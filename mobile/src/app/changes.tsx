// A session's changes, as the desktop's diff reader lists them
// (gui/src/components/ReviewPane.tsx): the views at the top (Uncommitted, the
// branch against its base, the last turn, Cavvy's own edits; a turn's, opened
// from it), then the files, each opening its diff full screen. Its branch's
// pull request, when it has one, opens in Safari. Commit and Push at the foot,
// under the thumb. Outside a Git repository, Cavvy's own edits are all there
// is. While the agent works in another worktree, that one is read, its branch
// against its base, as the desktop does.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, Linking, ScrollView, View } from "react-native";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { plural } from "../../../gui/src/lib/format";
import { incompleteLine } from "../../../gui/src/lib/turn-places";
import { machineById, openSession, say, splitKey, type OpenSession } from "../state/app";
import type { MachineStatus } from "../state/machine";
import { Store, useStore } from "../state/store";
import { changedOutside, commitUnavailable, emptyLine, fileKey, listing, load, loadPr, prLine, prs, VIEW_LABEL, type Answer, type Place, type Row, type Scope } from "../git/changes";
import { Counts, FileRow } from "../git/FileRow";
import { Button } from "../ui/Button";
import { Choice } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { Check, ChevronDown, GitPullRequestArrow, RefreshCw, Search, X } from "../ui/icons";

const IDLE = new Store<MachineStatus>({ phase: "off", attempt: 0 });

export default function ChangesSheet() {
    const { key: raw, turn } = useLocalSearchParams<{ key: string; turn?: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const s = useMemo(() => openSession(sessionKey), [sessionKey]);
    useEffect(() => markShown("changes"), []);
    if (!s) {
        return (
            <View>
                <SheetHeader title="Changes" />
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 18 }}>
                    This session's machine isn't connected
                </T>
            </View>
        );
    }
    const turnId = turn !== undefined && turn !== "" && Number.isSafeInteger(Number(turn)) ? Number(turn) : undefined;
    return <Changes s={s} turnId={turnId} />;
}

/** The branch of a worktree the agent works in, as the desktop names it (gui/src/lib/worktree-work.ts). */
const workingBranch = (w: { branch?: string; head?: string }) => w.branch || (w.head ? `Detached · ${w.head.slice(0, 7)}` : "Worktree");

/** The views another worktree has: Git's own, not the session's turns or edits. */
const AWAY_SCOPES: Scope[] = ["uncommitted", "branch"];
const OWN_SCOPES: Scope[] = ["uncommitted", "branch", "last-turn", "cavvy"];

function Changes({ s, turnId }: { s: OpenSession; turnId?: number }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const machine = machineById(splitKey(s.key).machineId);
    const phase = useStore(machine?.status ?? IDLE, (x) => x.phase);
    const connected = phase === "open";
    // Only what this sheet shows of the session: not every op of a turn streaming in.
    const loaded = useStore(s.store, (x) => x.view !== undefined);
    const filesChanged = useStore(s.store, (x) => x.view?.state.filesChanged ?? 0);
    const busy = useStore(s.store, (x) => x.view?.state.busy ?? false);
    const blocked = useStore(s.store, (x) => (x.view ? commitUnavailable(x.view.state, x.view.agents) : undefined));
    const untrusted = useStore(s.store, (x) => x.view?.state.trusted === false);
    const cwd = useStore(s.store, (x) => x.view?.state.cwd);
    const agentIn = useStore(s.store, (x) => x.view?.state.workingIn?.path);
    const agentBranch = useStore(s.store, (x) => (x.view?.state.workingIn ? workingBranch(x.view.state.workingIn) : undefined));
    const bump = useStore(changedOutside(s.key));
    const pr = useStore(prs, (all) => all[s.key]);

    // Opened from a turn: that turn. Otherwise where the agent works: its worktree on its branch, or the session's own folder.
    const [at, setAt] = useState<{ scope: Scope; worktree?: string }>(() => (turnId !== undefined ? { scope: "turn" } : agentIn ? { scope: "branch", worktree: agentIn } : { scope: "uncommitted" }));
    /** The base Branch view compares with, once one is picked (the main branch until then); kept across the views. */
    const [base, setBase] = useState<string>();
    const place: Place = useMemo(
        () => ({ scope: at.scope, ...(at.worktree !== undefined ? { worktree: at.worktree } : {}), ...(at.scope === "branch" && base ? { base } : {}), ...(at.scope === "turn" ? { turnId } : {}) }),
        [at, base, turnId],
    );
    const [choosingBase, setChoosingBase] = useState(false);
    const [again, setAgain] = useState(0);
    const away = place.worktree !== undefined;
    // The agent moving to another worktree, or back, while the sheet is open: it follows, as the desktop's reader does.
    const agentWas = useRef(agentIn);
    useEffect(() => {
        const was = agentWas.current;
        agentWas.current = agentIn;
        if (agentIn === was) return;
        if (agentIn !== undefined) setAt({ scope: "branch", worktree: agentIn });
        else if (at.worktree !== undefined && at.worktree === was) setAt({ scope: "uncommitted" });
        setBase(undefined);
    }, [agentIn]);

    const st = useMemo(() => listing(s.key, place), [s, place]);
    const l = useStore(st);
    // Outside a repository, git has nothing to say: Cavvy's own record is all there is.
    const noRepo = !away && place.scope !== "cavvy" && l.answer?.repo === false;
    const shown: Place = useMemo(() => (noRepo ? { scope: "cavvy" } : place), [noRepo, place]);
    const shownSt = useMemo(() => (noRepo ? listing(s.key, shown) : st), [noRepo, s, shown, st]);
    const sl = useStore(shownSt);
    const a = sl.answer;

    // Asked again as edits land, when a turn starts or ends, after a commit or a push here, on coming back to the app, and on Refresh.
    useEffect(() => {
        if (connected) void load(s, place);
    }, [s, st, connected, filesChanged, busy, bump, again]);
    useEffect(() => {
        if (connected && noRepo) void load(s, shown);
    }, [s, shownSt, connected, noRepo, filesChanged, busy, bump, again]);
    useEffect(() => {
        const sub = AppState.addEventListener("change", (x) => x === "active" && setAgain((n) => n + 1));
        return () => sub.remove();
    }, []);
    // Whether it's a repository, on the Cavvy edits tab too (which git isn't asked for).
    const ownGit = useMemo(() => listing(s.key, { scope: "uncommitted" }), [s]);
    const ownRepo = useStore(ownGit, (x) => x.answer?.repo);
    const repo = (place.scope === "cavvy" ? ownRepo : l.answer?.repo) === true;
    // The branch's pull request: as the sheet opens, on Refresh and after a push here (the machine keeps it a minute).
    useEffect(() => {
        if (connected && repo && !away) loadPr(s);
    }, [s, connected, repo, away, bump, again]);

    // A Branch view that failed (no main branch to default to) still needs branches to pick from: the folder's own list has them.
    const fallbackSt = useMemo(() => listing(s.key, { scope: "uncommitted", ...(at.worktree !== undefined ? { worktree: at.worktree } : {}) }), [s, at.worktree]);
    const fallback = useStore(fallbackSt, (x) => x.answer);
    useEffect(() => {
        if (choosingBase && connected && !a?.bases?.length && !fallbackSt.get().answer) void load(s, { scope: "uncommitted", ...(at.worktree !== undefined ? { worktree: at.worktree } : {}) });
    }, [choosingBase]);

    const openFile = useCallback(
        (f: Row) => {
            router.push({
                pathname: "/diff",
                params: {
                    key: s.key,
                    scope: shown.scope,
                    file: fileKey(f),
                    ...(shown.base ? { base: shown.base } : {}),
                    ...(shown.turnId !== undefined ? { turn: String(shown.turnId) } : {}),
                    ...(shown.worktree !== undefined ? { worktree: shown.worktree } : {}),
                },
            });
        },
        [s, shown],
    );

    const pick = (next: { scope: Scope; worktree?: string }) => {
        void Haptics.selectionAsync().catch(() => undefined);
        setChoosingBase(false);
        // Back to the session's own folder: Branch compares with its main branch again.
        if (next.worktree !== at.worktree) setBase(undefined);
        setAt(next);
    };

    if (choosingBase) {
        const bases = a?.bases?.length ? a : fallback;
        return (
            <BasePicker
                bases={bases?.bases ?? []}
                tokens={bases?.baseTokens}
                current={a?.base ? (a.base.refToken ?? a.base.ref) : (place.base ?? a?.defaultBaseToken ?? a?.defaultBase)}
                onPick={(b) => {
                    void Haptics.selectionAsync().catch(() => undefined);
                    setBase(b);
                    setChoosingBase(false);
                }}
                onClose={() => setChoosingBase(false)}
            />
        );
    }

    // The views, as tabs: another worktree has Git's only; a turn opened from the conversation comes first.
    const turnLabel = (() => {
        const i = a?.turns?.findIndex((t) => t.id === place.turnId) ?? -1;
        return i < 0 ? "Turn" : `Turn ${i + 1}`;
    })();
    const scopes = away ? AWAY_SCOPES : OWN_SCOPES;
    const tabs: Tab[] = noRepo
        ? []
        : [
              ...(turnId !== undefined && !away ? [{ id: "turn", label: turnLabel, to: { scope: "turn" as const }, on: place.scope === "turn" }] : []),
              ...scopes.map((sc) => ({ id: sc, label: VIEW_LABEL[sc as Exclude<Scope, "turn">], to: { scope: sc, worktree: at.worktree }, on: place.scope === sc })),
          ];

    const files = a?.files ?? [];
    const more = a?.more ?? 0;
    const count = files.length + more;
    const head = a?.head?.branch ?? (a?.head?.sha ? `HEAD ${a.head.sha.slice(0, 7)}` : undefined);
    const turnPrompt = shown.scope === "turn" || shown.scope === "last-turn" ? a?.turns?.find((t) => t.id === a.turnId)?.prompt : undefined;
    const incomplete = shown.scope !== "cavvy" && (a?.incomplete || a?.notes?.length) ? incompleteLine(a?.notes) : undefined;
    const own = repo && !away && !noRepo;
    const canCommit = place.scope === "uncommitted" && own;
    const committable = files.some((f) => f.kind !== "folder" && f.kind !== "repo");
    const footer = own;
    const footerHeight = footer ? 50 + 12 + (blocked ? 44 : 0) : 0;

    const note = (text: string, tone: "fg3" | "warn" | "danger" = "fg3", key?: string) => (
        <T key={key} v="sub" tone={tone} selectable style={{ paddingHorizontal: 20, paddingBottom: 8 }}>
            {text}
        </T>
    );

    let body: React.ReactNode;
    if (!a && !connected) body = note(`${machine?.name ?? "Its machine"} isn't connected.`);
    else if (!a && sl.error) body = <Failed text={sl.error} base={shown.scope === "branch" ? () => setChoosingBase(true) : undefined} onRetry={() => setAgain((n) => n + 1)} />;
    else if (!a || !loaded) body = <ActivityIndicator color={p.fg3} style={{ padding: 30 }} />;
    else
        body = (
            <>
                {!connected ? note(`${machine?.name ?? "Its machine"} isn't connected.`, "warn") : null}
                {away ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 20, paddingBottom: 8 }}>
                        <T v="sub" tone="fg3" style={{ flex: 1 }} numberOfLines={2}>
                            Viewing{" "}
                            <T v="sub" weight="600">
                                {agentBranch ?? place.worktree}
                            </T>
                            , read-only.
                        </T>
                        <Tap accessibilityRole="button" onPress={() => pick({ scope: "uncommitted" })} style={{ minHeight: 36, justifyContent: "center" }}>
                            <T v="sub" tone="accent">
                                Back to this session
                            </T>
                        </Tap>
                    </View>
                ) : null}
                {noRepo && l.answer?.reason ? note(l.answer.reason) : null}
                {sl.error ? note(sl.error, "danger") : null}
                {incomplete ? note(a.incomplete ? incomplete.text : (a.notes?.[0] ?? incomplete.text), "warn") : null}
                {turnPrompt ? (
                    <T v="sub" tone="fg2" numberOfLines={2} style={{ paddingHorizontal: 20, paddingBottom: 8 }}>
                        {turnPrompt}
                    </T>
                ) : null}
                <Summary
                    head={shown.scope === "uncommitted" || shown.scope === "branch" ? head : undefined}
                    base={shown.scope === "branch" ? (a.base?.ref ?? a.defaultBase ?? "a base") : undefined}
                    onBase={() => setChoosingBase(true)}
                    count={count}
                    atLeast={!!a.moreAtLeast}
                    a={a}
                />
                {own && pr?.pr ? (
                    <Choice
                        label={`#${pr.pr.number} ${pr.pr.title}`}
                        detail={prLine(pr.pr)}
                        icon={<GitPullRequestArrow size={20} color={p.fg2} />}
                        onPress={() => void Linking.openURL(pr.pr!.url).catch(() => say("Couldn't open it", "error"))}
                    />
                ) : own && pr?.error ? (
                    note("PR state unavailable. Open Push to check the repository.")
                ) : null}
                {files.length ? <Files files={files} onOpen={openFile} /> : note(emptyLine(shown.scope, a))}
                {more ? note(`${more.toLocaleString()}${a.moreAtLeast ? "+" : ""} more not shown`) : null}
            </>
        );

    return (
        <>
            <ScrollView style={{ backgroundColor: p.sheet }} stickyHeaderIndices={[0]} contentContainerStyle={{ paddingBottom: insets.bottom + 20 + footerHeight }}>
                <View collapsable={false} style={{ backgroundColor: p.sheet, paddingBottom: tabs.length ? 10 : 2 }}>
                    <SheetHeader
                        title="Changes"
                        right={
                            <Tap
                                accessibilityRole="button"
                                accessibilityLabel="Refresh"
                                disabled={!connected || sl.loading}
                                onPress={() => setAgain((n) => n + 1)}
                                style={{
                                    width: 42,
                                    height: 42,
                                    borderRadius: 21,
                                    alignItems: "center",
                                    justifyContent: "center",
                                    backgroundColor: p.sheet2,
                                    borderWidth: hairline,
                                    borderColor: p.ctlStroke,
                                }}
                            >
                                {sl.loading && a ? <ActivityIndicator size="small" color={p.fg3} /> : <RefreshCw size={18} color={connected ? p.fg : p.fg4} strokeWidth={2} />}
                            </Tap>
                        }
                    />
                    {tabs.length ? <Tabs tabs={tabs} onPick={pick} /> : null}
                </View>
                {body}
            </ScrollView>
            {footer ? (
                <View
                    style={{
                        position: "absolute",
                        left: 0,
                        right: 0,
                        bottom: 0,
                        borderTopWidth: hairline,
                        borderTopColor: p.line,
                        paddingHorizontal: 16,
                        paddingTop: 12,
                        paddingBottom: insets.bottom + 10,
                        gap: 10,
                        backgroundColor: p.sheet,
                    }}
                >
                    {blocked ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 34 }}>
                            <T v="meta" tone="fg3" style={{ flex: 1 }} numberOfLines={2}>
                                {blocked}
                            </T>
                            {untrusted && cwd && machine ? (
                                <Tap
                                    accessibilityRole="button"
                                    onPress={() =>
                                        Alert.alert(`Trust ${cwd.split("/").filter(Boolean).pop() ?? cwd}?`, "Its settings can run commands on this machine.", [
                                            { text: "Cancel", style: "cancel" },
                                            {
                                                text: "Trust",
                                                onPress: () => void machine.call("projects.trust", { path: cwd, trust: true }).catch((e: Error) => say(e.message || "Couldn't trust it", "error")),
                                            },
                                        ])
                                    }
                                    style={{ minHeight: 34, justifyContent: "center" }}
                                >
                                    <T v="sub" tone="accent">
                                        Trust
                                    </T>
                                </Tap>
                            ) : null}
                        </View>
                    ) : null}
                    <View style={{ flexDirection: "row", gap: 10 }}>
                        {canCommit ? (
                            <Button
                                size="lg"
                                label="Commit…"
                                disabled={!loaded || !!blocked || !connected || !committable || !!sl.error}
                                onPress={() => router.push({ pathname: "/commit", params: { key: s.key } })}
                                style={{ flex: 1 }}
                            />
                        ) : null}
                        <Button
                            size="lg"
                            kind="ink"
                            label="Push…"
                            disabled={!loaded || !!blocked || !connected}
                            onPress={() => router.push({ pathname: "/publish", params: { key: s.key } })}
                            style={{ flex: 1 }}
                        />
                    </View>
                </View>
            ) : null}
        </>
    );
}

/** Why the view couldn't be read, and a way on: again, or (Branch) another base. */
function Failed({ text, base, onRetry }: { text: string; base?: () => void; onRetry: () => void }) {
    return (
        <View style={{ paddingHorizontal: 20, paddingTop: 4, gap: 14 }}>
            <T v="sub" tone="fg2" selectable>
                {text}
            </T>
            <View style={{ flexDirection: "row", gap: 10 }}>
                {base ? <Button label="Pick a base" onPress={base} /> : null}
                <Button label="Try again" onPress={onRetry} />
            </View>
        </View>
    );
}

/** "feature/x · 4 files +120 −30"; in Branch view, the base it's compared with, which opens the list of branches. */
function Summary({ head, base, onBase, count, atLeast, a }: { head?: string; base?: string; onBase: () => void; count: number; atLeast: boolean; a: Answer }) {
    const p = usePalette();
    if (!count && !base) return head ? <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingBottom: 8 }}>{`On ${head}`}</T> : null;
    return (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 8, rowGap: 2, paddingHorizontal: 20, paddingBottom: 8 }}>
            {head ? (
                <T v="sub" tone="fg3" numberOfLines={1} style={{ flexShrink: 1 }}>
                    {head}
                </T>
            ) : null}
            {base ? (
                <Tap
                    accessibilityRole="button"
                    accessibilityLabel={`Compared with ${base}. Compare with another branch`}
                    onPress={onBase}
                    style={{ flexDirection: "row", alignItems: "center", gap: 3, minHeight: 32, flexShrink: 1 }}
                >
                    <T v="sub" tone="fg2" numberOfLines={1} style={{ flexShrink: 1 }}>
                        vs {base}
                    </T>
                    <ChevronDown size={15} color={p.fg3} strokeWidth={2} />
                </Tap>
            ) : null}
            {count ? (
                <T v="sub" tone="fg3">
                    {atLeast ? `${count.toLocaleString()}+ files` : plural(count, "file")}
                </T>
            ) : null}
            <Counts added={a.added} removed={a.removed} />
        </View>
    );
}

const Files = memo(function Files({ files, onOpen }: { files: Row[]; onOpen: (f: Row) => void }) {
    return (
        <View>
            {files.map((f) => (
                <FileRow key={fileKey(f)} f={f} onOpen={onOpen} />
            ))}
        </View>
    );
});

type Tab = { id: string; label: string; to: { scope: Scope; worktree?: string }; on: boolean };

function Tabs({ tabs, onPick }: { tabs: Tab[]; onPick: (to: Tab["to"]) => void }) {
    const p = usePalette();
    return (
        <View collapsable={false} style={{ height: 36 }}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 12, gap: 2, alignItems: "center" }}>
                {tabs.map((t) => (
                    <Tap
                        key={t.id}
                        accessibilityRole="tab"
                        accessibilityLabel={t.label}
                        accessibilityState={{ selected: t.on }}
                        onPress={() => !t.on && onPick(t.to)}
                        style={{ height: 36, paddingHorizontal: 13, borderRadius: 18, justifyContent: "center", backgroundColor: t.on ? p.sheet2 : "transparent" }}
                    >
                        <T v="meta" weight={t.on ? "600" : "500"} tone={t.on ? "fg" : "fg3"} numberOfLines={1}>
                            {t.label}
                        </T>
                    </Tap>
                ))}
            </ScrollView>
        </View>
    );
}

/** Shown at once; typing narrows the rest. */
const BASES_SHOWN = 80;

/** The branch Branch view compares with: local and remote branches, the most recently changed first, as the desktop's BasePicker. */
function BasePicker({ bases, tokens, current, onPick, onClose }: { bases: string[]; tokens?: (string | null)[]; current?: string; onPick: (base: string) => void; onClose: () => void }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const [q, setQ] = useState("");
    const field = useRef<React.ComponentRef<typeof TextInput>>(null);
    const needle = q.trim().toLowerCase();
    const rows = bases.map((name, i) => ({ name, key: tokens?.[i] ?? name })).filter((b) => !needle || b.name.toLowerCase().includes(needle));
    return (
        <ScrollView
            style={{ backgroundColor: p.sheet }}
            stickyHeaderIndices={[0]}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        >
            <View collapsable={false} style={{ backgroundColor: p.sheet, paddingBottom: 6 }}>
                <SheetHeader title="Compare with" onClose={onClose} />
                {bases.length > 8 ? (
                    <View
                        style={{
                            marginHorizontal: 16,
                            marginBottom: 6,
                            height: 42,
                            borderRadius: 21,
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 8,
                            paddingLeft: 14,
                            paddingRight: 6,
                            backgroundColor: p.sheet2,
                            borderWidth: hairline,
                            borderColor: p.ctlStroke,
                        }}
                    >
                        <Search size={17} color={p.fg3} strokeWidth={2} />
                        <TextInput
                            ref={field}
                            onChangeText={setQ}
                            placeholder="Find a branch"
                            placeholderTextColor={p.fg4}
                            autoCorrect={false}
                            autoCapitalize="none"
                            returnKeyType="search"
                            style={{ flex: 1, color: p.fg, fontSize: 16, height: 42 }}
                        />
                        {q ? (
                            <Tap
                                accessibilityRole="button"
                                accessibilityLabel="Clear"
                                onPress={() => {
                                    field.current?.clear();
                                    setQ("");
                                }}
                                style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
                            >
                                <X size={16} color={p.fg3} strokeWidth={2.2} />
                            </Tap>
                        ) : null}
                    </View>
                ) : null}
            </View>
            {!bases.length ? (
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
                    No branches to compare with
                </T>
            ) : !rows.length ? (
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
                    No branches match
                </T>
            ) : (
                rows.slice(0, BASES_SHOWN).map((b) => (
                    <Tap
                        key={b.key}
                        feedback="fill"
                        accessibilityRole="button"
                        accessibilityState={{ selected: b.key === current }}
                        onPress={() => onPick(b.key)}
                        style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, minHeight: 50 }}
                    >
                        <T v="row" mono numberOfLines={1} style={{ flex: 1 }}>
                            {b.name}
                        </T>
                        {b.key === current ? <Check size={18} color={p.fg} strokeWidth={2.4} /> : null}
                    </Tap>
                ))
            )}
            {rows.length > BASES_SHOWN ? (
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 12 }}>
                    {rows.length - BASES_SHOWN} more: type to find them
                </T>
            ) : null}
        </ScrollView>
    );
}
