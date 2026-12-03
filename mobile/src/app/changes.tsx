// A session's changes, to read: the views at the top (Uncommitted, the branch
// against its base, the last turn, Cavvy's own edits; a turn's, opened from
// it), then each file's name over its lines, one long page; a name folds its
// lines away, and stays at the top while they pass. Its branch's pull request,
// when it has one, opens in Safari. Commit and Push in the bar at the foot,
// under the thumb. Outside a Git repository, Cavvy's own edits are all there
// is. While the agent works in another worktree, that one is read, its branch
// against its base, as the desktop does.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, Linking, ScrollView, SectionList, View } from "react-native";
import type { DiffLine } from "@shared/protocol";
import { CHANGE_WORD, dirOf, nameOf } from "../../../gui/src/lib/inspector";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { plural } from "../../../gui/src/lib/format";
import { incompleteLine } from "../../../gui/src/lib/turn-places";
import { machineById, openSession, say, splitKey, type OpenSession } from "../state/app";
import type { MachineStatus } from "../state/machine";
import { Store, useStore } from "../state/store";
import { changedOutside, changeOf, commitUnavailable, countsText, emptyLine, fileKey, listing, load, loadPr, prLine, prs, VIEW_LABEL, type Place, type Row, type Scope } from "../git/changes";
import { Counts, fileTag } from "../git/FileRow";
import { Chip } from "../home/Home";
import { Button } from "../ui/Button";
import { Tile } from "../ui/Choice";
import { DiffLineRow } from "../ui/Diff";
import { NavBar } from "../ui/NavBar";
import { markShown } from "../ui/perf";
import { Round } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, radius, usePalette, type Palette } from "../ui/theme";
import { Check, ChevronDown, ChevronRight, CloudUpload, GitBranch, GitCommitHorizontal, GitPullRequestArrow, Maximize2, RefreshCw, Search, X } from "../ui/icons";

const IDLE = new Store<MachineStatus>({ phase: "off", attempt: 0 });

export default function ChangesSheet() {
    const { key: raw, turn, worktree } = useLocalSearchParams<{ key: string; turn?: string; worktree?: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const s = useMemo(() => openSession(sessionKey), [sessionKey]);
    useEffect(() => markShown("changes"), []);
    if (!s) {
        return (
            <Screen>
                <NavBar title="Changes" line />
                <T v="small" tone="fg3" style={{ paddingHorizontal: 16, paddingVertical: 16 }}>
                    This session's machine isn't connected
                </T>
            </Screen>
        );
    }
    const turnId = turn !== undefined && turn !== "" && Number.isSafeInteger(Number(turn)) ? Number(turn) : undefined;
    return <Changes s={s} turnId={turnId} worktree={worktree || undefined} />;
}

/** The branch of a worktree the agent works in, as the desktop names it (gui/src/lib/worktree-work.ts). */
const workingBranch = (w: { branch?: string; head?: string }) => w.branch || (w.head ? `Detached · ${w.head.slice(0, 7)}` : "Worktree");

/** The views another worktree has: Git's own, not the session's turns or edits. */
const AWAY_SCOPES: Scope[] = ["uncommitted", "branch"];
const OWN_SCOPES: Scope[] = ["uncommitted", "branch", "last-turn", "cavvy"];

/** `turnId`: a turn's, opened from its card; `worktree`: another worktree that turn worked in (its card's row). */
function Changes({ s, turnId, worktree: given }: { s: OpenSession; turnId?: number; worktree?: string }) {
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
    const [at, setAt] = useState<{ scope: Scope; worktree?: string }>(() =>
        turnId !== undefined ? { scope: "turn", worktree: given } : given !== undefined ? { scope: "branch", worktree: given } : agentIn ? { scope: "branch", worktree: agentIn } : { scope: "uncommitted" },
    );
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
        return i < 0 ? "Turn" : `Turn ${a!.turns![i]!.n ?? i + 1}`;
    })();
    const scopes = away ? AWAY_SCOPES : OWN_SCOPES;
    const tabs: Tab[] = noRepo
        ? []
        : [
              ...(turnId !== undefined && at.worktree === given ? [{ id: "turn", label: turnLabel, to: { scope: "turn" as const, worktree: given }, on: place.scope === "turn" }] : []),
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
    const project = useStore(s.store, (x) => x.view?.state.projectName);

    const note = (text: string, tone: "fg3" | "warn" | "danger" = "fg3", key?: string) => (
        <T key={key} v="small" tone={tone} selectable style={{ paddingHorizontal: 16, paddingBottom: 10 }}>
            {text}
        </T>
    );

    // Each file's lines under its name, as one long list. A short set of changes opens whole; a long one opens file by file.
    const lines = useMemo(() => files.reduce((n, f) => n + f.hunks.reduce((m, h) => m + h.lines.length, 0), 0), [files]);
    const openAll = lines <= 600;
    const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
    const sections = useMemo(
        () =>
            files.map((f) => {
                const key = fileKey(f);
                const open = openAll !== toggled.has(key);
                return { key, f, open, data: open ? rowsOf(f, key) : [] };
            }),
        [files, openAll, toggled],
    );
    const toggle = useCallback((key: string) => {
        setToggled((was) => {
            const next = new Set(was);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    }, []);
    const renderItem = useCallback(({ item }: { item: DRow }) => <DiffRow r={item} p={p} onOpen={openFile} />, [p, openFile]);

    let top: React.ReactNode;
    if (!a && !connected) top = note(`${machine?.name ?? "Its machine"} isn't connected.`);
    else if (!a && sl.error) top = <Failed text={sl.error} base={shown.scope === "branch" ? () => setChoosingBase(true) : undefined} onRetry={() => setAgain((n) => n + 1)} />;
    else if (!a || !loaded) top = <ActivityIndicator color={p.fg3} style={{ padding: 30 }} />;
    else
        top = (
            <>
                {!connected ? note(`${machine?.name ?? "Its machine"} isn't connected.`, "warn") : null}
                {away ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingBottom: 8 }}>
                        <T v="small" tone="fg3" style={{ flex: 1 }} numberOfLines={2}>
                            Viewing{" "}
                            <T v="small" weight="600">
                                {agentBranch ?? place.worktree}
                            </T>
                            , read-only.
                        </T>
                        <Tap accessibilityRole="button" onPress={() => pick({ scope: "uncommitted" })} style={{ minHeight: 36, justifyContent: "center" }}>
                            <T v="small" weight="600" tone="accentText">
                                Back to this session
                            </T>
                        </Tap>
                    </View>
                ) : null}
                {noRepo && l.answer?.reason ? note(l.answer.reason) : null}
                {sl.error ? note(sl.error, "danger") : null}
                {incomplete ? note(a.incomplete ? incomplete.text : (a.notes?.[0] ?? incomplete.text), "warn") : null}
                {turnPrompt ? (
                    <T v="small" tone="fg2" numberOfLines={2} style={{ paddingHorizontal: 16, paddingBottom: 10 }}>
                        {turnPrompt}
                    </T>
                ) : null}
                <Summary head={shown.scope === "uncommitted" || shown.scope === "branch" ? head : undefined} base={shown.scope === "branch" ? (a.base?.ref ?? a.defaultBase ?? "a base") : undefined} onBase={() => setChoosingBase(true)} project={project} />
                {own && pr?.pr ? (
                    <Tap
                        feedback="fill"
                        hitSlop={0}
                        accessibilityRole="link"
                        accessibilityLabel={`Pull request ${pr.pr.number}, ${pr.pr.title}, ${prLine(pr.pr)}`}
                        onPress={() => void Linking.openURL(pr.pr!.url).catch(() => say("Couldn't open it", "error"))}
                        style={{ flexDirection: "row", alignItems: "center", gap: 12, marginHorizontal: 16, marginBottom: 12, paddingVertical: 10, paddingLeft: 12, paddingRight: 10, borderRadius: radius.card, borderWidth: hairline, borderColor: p.cardStroke, backgroundColor: p.card }}
                    >
                        <Tile>
                            <GitPullRequestArrow size={19} color={p.fg2} strokeWidth={2} />
                        </Tile>
                        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                            <T weight="600" numberOfLines={1} style={{ fontSize: 15.5, lineHeight: 21 }}>
                                #{pr.pr.number} {pr.pr.title}
                            </T>
                            <T v="sub" tone="fg3" numberOfLines={1}>
                                {prLine(pr.pr)}
                            </T>
                        </View>
                        <ChevronRight size={18} color={p.fg4} strokeWidth={2} />
                    </Tap>
                ) : own && pr?.error ? (
                    note("PR state unavailable. Open Push to check the repository.")
                ) : null}
                {files.length ? null : note(emptyLine(shown.scope, a))}
            </>
        );

    return (
        <Screen>
            <NavBar
                title="Changes"
                sub={
                    a && count ? (
                        <>
                            <T v="meta" tone="fg3">
                                {a.moreAtLeast ? `${count.toLocaleString()}+ files` : plural(count, "file")}
                            </T>
                            <Counts added={a.added} removed={a.removed} />
                        </>
                    ) : undefined
                }
                right={
                    <Round accessibilityLabel="Refresh" disabled={!connected || sl.loading} onPress={() => setAgain((n) => n + 1)}>
                        {sl.loading && a ? <ActivityIndicator size="small" color={p.fg3} /> : <RefreshCw size={20} color={connected ? p.fg : p.fg4} strokeWidth={2} />}
                    </Round>
                }
            />
            {tabs.length ? <Tabs tabs={tabs} onPick={pick} /> : <View style={{ height: hairline, backgroundColor: p.line }} />}
            <SectionList
                style={{ flex: 1 }}
                sections={sections}
                keyExtractor={(r) => r.key}
                renderItem={renderItem}
                renderSectionHeader={({ section }) => <FileHead f={section.f} open={section.open} onToggle={() => toggle(section.key)} onOpen={openFile} />}
                renderSectionFooter={({ section }) => (section.open ? <View style={{ height: 4, backgroundColor: p.well }} /> : null)}
                stickySectionHeadersEnabled
                ListHeaderComponent={<View style={{ paddingTop: 12 }}>{top}</View>}
                ListFooterComponent={
                    <>
                        {files.length ? <View style={{ height: hairline, backgroundColor: p.line }} /> : null}
                        {more && a ? <View style={{ paddingTop: 12 }}>{note(`${more.toLocaleString()}${a.moreAtLeast ? "+" : ""} more not shown`)}</View> : null}
                    </>
                }
                contentContainerStyle={{ paddingBottom: (footer ? 0 : insets.bottom) + 24 }}
                initialNumToRender={40}
                maxToRenderPerBatch={40}
                windowSize={11}
            />
            {footer ? (
                <View style={{ borderTopWidth: hairline, borderTopColor: p.line, paddingHorizontal: 16, paddingTop: 10, paddingBottom: insets.bottom + 4, gap: 8, backgroundColor: p.base }}>
                    {blocked ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 34 }}>
                            <T v="sub" tone="fg3" style={{ flex: 1 }} numberOfLines={2}>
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
                                    <T v="small" weight="600" tone="accentText">
                                        Trust
                                    </T>
                                </Tap>
                            ) : null}
                        </View>
                    ) : null}
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <View style={{ flex: 1, minWidth: 0 }}>
                            <T weight="600" numberOfLines={1} style={{ fontSize: 15, lineHeight: 20 }}>
                                {canCommit && committable ? "Not committed" : canCommit ? "Nothing to commit" : VIEW_LABEL[(shown.scope === "turn" ? "last-turn" : shown.scope) as Exclude<Scope, "turn">]}
                            </T>
                            {head ? (
                                <T v="meta" tone="fg3" numberOfLines={1} ellipsizeMode="middle">
                                    On {head}
                                </T>
                            ) : null}
                        </View>
                        {/* The one filled button is the next thing to do: commit what's there, then push. */}
                        <Button
                            kind={canCommit && committable ? "plain" : "ink"}
                            label="Push…"
                            icon={<CloudUpload size={18} color={!loaded || !!blocked || !connected ? p.fg3 : canCommit && committable ? p.fg : p.inkFg} strokeWidth={2} />}
                            disabled={!loaded || !!blocked || !connected}
                            onPress={() => router.push({ pathname: "/publish", params: { key: s.key } })}
                            style={{ paddingLeft: 14, paddingRight: 16 }}
                        />
                        {canCommit && committable ? (
                            <Button
                                kind="ink"
                                label="Commit…"
                                icon={<GitCommitHorizontal size={18} color={!loaded || !!blocked || !connected || !!sl.error ? p.fg3 : p.inkFg} strokeWidth={2} />}
                                disabled={!loaded || !!blocked || !connected || !!sl.error}
                                onPress={() => router.push({ pathname: "/commit", params: { key: s.key } })}
                                style={{ paddingLeft: 14, paddingRight: 16 }}
                            />
                        ) : null}
                    </View>
                </View>
            ) : null}
        </Screen>
    );
}

/** A row under a file's name: a line of its diff, the gap between two parts of it, or a word in place of lines. */
type DRow = { key: string; l: DiffLine } | { key: string; gap: number } | { key: string; note: string; open?: Row };

function rowsOf(f: Row, key: string): DRow[] {
    // Its lines didn't come with the list (too long to send with it): it opens by itself.
    if (f.deferred) return [{ key: `${key}:d`, note: "Too long to show here.", open: f }];
    if (f.note) return [{ key: `${key}:n`, note: f.note }];
    if (!f.hunks.length) return [{ key: `${key}:e`, note: "No lines changed." }];
    const out: DRow[] = [];
    let n = 0;
    f.hunks.forEach((h, hi) => {
        if (hi > 0 || h.oldStart > 1) out.push({ key: `${key}:g${hi}`, gap: h.newStart });
        for (const l of h.lines) out.push({ key: `${key}:${n++}`, l });
    });
    if (f.truncated) out.push({ key: `${key}:t`, note: "The rest of this diff is too long to show here.", open: f });
    return out;
}

const DiffRow = memo(function DiffRow({ r, p, onOpen }: { r: DRow; p: Palette; onOpen: (f: Row) => void }) {
    if ("l" in r)
        return (
            <View style={{ backgroundColor: p.well }}>
                <DiffLineRow l={r.l} p={p} both />
            </View>
        );
    if ("gap" in r)
        return (
            <View accessibilityLabel={`Line ${r.gap}`} style={{ backgroundColor: p.well, paddingVertical: 4 }}>
                <View style={{ backgroundColor: p.fill1, paddingVertical: 3, paddingLeft: 73 }}>
                    <T mono tone="fg3" style={{ fontSize: 11.5, lineHeight: 16 }}>
                        Line {r.gap}
                    </T>
                </View>
            </View>
        );
    return (
        <View style={{ backgroundColor: p.well, flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44, paddingHorizontal: 16 }}>
            <T v="small" tone="fg3" style={{ flex: 1 }}>
                {r.note}
            </T>
            {r.open ? (
                <Tap accessibilityRole="button" accessibilityLabel="Open this file's diff" onPress={() => onOpen(r.open!)} style={{ minHeight: 36, justifyContent: "center" }}>
                    <T v="small" weight="600" tone="accentText">
                        Open
                    </T>
                </Tap>
            ) : null}
        </View>
    );
});

/** A changed file's name over its lines: its folder quiet before it, what's unusual about the change, its counts. It folds its lines away. */
const FileHead = memo(function FileHead({ f, open, onToggle, onOpen }: { f: Row; open: boolean; onToggle: () => void; onOpen: (f: Row) => void }) {
    const p = usePalette();
    const ch = changeOf(f);
    const tag = fileTag(f) ?? (ch === "added" ? "new" : ch === "deleted" ? "deleted" : undefined);
    const gone = ch === "deleted";
    return (
        <View style={{ minHeight: 46, flexDirection: "row", alignItems: "center", paddingRight: 4, backgroundColor: p.base, borderTopWidth: hairline, borderTopColor: p.line, borderBottomWidth: open ? hairline : 0, borderBottomColor: p.line }}>
            <Tap
                feedback="dim"
                hitSlop={0}
                accessibilityRole="button"
                accessibilityLabel={[f.path, CHANGE_WORD[ch], countsText(f.added, f.removed)].filter(Boolean).join(", ")}
                accessibilityState={{ expanded: open }}
                onPress={onToggle}
                style={{ flex: 1, minHeight: 46, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 10, paddingRight: 4 }}
            >
                {open ? <ChevronDown size={16} color={p.fg3} strokeWidth={2} /> : <ChevronRight size={16} color={p.fg3} strokeWidth={2} />}
                <T mono numberOfLines={1} ellipsizeMode="head" style={{ flex: 1, fontSize: 13, lineHeight: 18, color: p.fg3 }}>
                    {dirOf(f.path)}
                    <T mono weight="600" style={{ fontSize: 13, lineHeight: 18, color: p.fg }}>
                        {nameOf(f.path)}
                    </T>
                </T>
                {tag ? (
                    <View style={{ paddingHorizontal: 7, paddingVertical: 1, borderRadius: 7, backgroundColor: gone ? p.dangerBg : ch === "added" ? p.okBg : p.sheet2 }}>
                        <T weight="600" numberOfLines={1} style={{ fontSize: 11.5, lineHeight: 16, maxWidth: 120, color: gone ? p.danger : ch === "added" ? p.ok : p.fg2 }}>
                            {tag}
                        </T>
                    </View>
                ) : null}
                <Counts added={f.added} removed={f.removed} />
            </Tap>
            <Tap accessibilityRole="button" accessibilityLabel={`Open ${nameOf(f.path)} by itself`} hitSlop={4} onPress={() => onOpen(f)} style={{ width: 38, height: 38, borderRadius: 11, alignItems: "center", justifyContent: "center" }}>
                <Maximize2 size={15} color={p.fg3} strokeWidth={2} />
            </Tap>
        </View>
    );
});

/** Why the view couldn't be read, and a way on: again, or (Branch) another base. */
function Failed({ text, base, onRetry }: { text: string; base?: () => void; onRetry: () => void }) {
    return (
        <View style={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 12, gap: 14 }}>
            <T v="small" tone="fg2" selectable>
                {text}
            </T>
            <View style={{ flexDirection: "row", gap: 10 }}>
                {base ? <Button label="Pick a base" onPress={base} /> : null}
                <Button label="Try again" onPress={onRetry} />
            </View>
        </View>
    );
}

/** Where the changes are: the branch, in the project; in Branch view, the base it's compared with, which opens the list of branches. */
function Summary({ head, base, onBase, project }: { head?: string; base?: string; onBase: () => void; project?: string }) {
    const p = usePalette();
    if (!head && !base) return null;
    return (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 6, rowGap: 2, paddingHorizontal: 16, paddingBottom: 12 }}>
            <GitBranch size={14} color={p.fg3} strokeWidth={2} />
            {head ? (
                <T mono tone="fg2" numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, fontSize: 12.5, lineHeight: 18 }}>
                    {head}
                </T>
            ) : null}
            {base ? (
                <Tap accessibilityRole="button" accessibilityLabel={`Compared with ${base}. Compare with another branch`} onPress={onBase} style={{ flexDirection: "row", alignItems: "center", gap: 3, minHeight: 32, flexShrink: 1 }}>
                    <T v="meta" weight="600" tone="accentText" numberOfLines={1} style={{ flexShrink: 1 }}>
                        vs {base}
                    </T>
                    <ChevronDown size={15} color={p.accentText} strokeWidth={2} />
                </Tap>
            ) : project ? (
                <T v="meta" tone="fg3" numberOfLines={1}>
                    in {project}
                </T>
            ) : null}
        </View>
    );
}

type Tab = { id: string; label: string; to: { scope: Scope; worktree?: string }; on: boolean };

/** The views of the changes, as the list's filters are: the one shown takes the accent. */
function Tabs({ tabs, onPick }: { tabs: Tab[]; onPick: (to: Tab["to"]) => void }) {
    const p = usePalette();
    return (
        <View collapsable={false} style={{ borderBottomWidth: hairline, borderBottomColor: p.line }}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 8, paddingTop: 4, paddingBottom: 10, alignItems: "center" }}>
                {tabs.map((t) => (
                    <Chip key={t.id} label={t.label} on={t.on} onPress={() => !t.on && onPick(t.to)} />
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
        <Screen>
        <NavBar close title="Compare with" onBack={onClose} />
        <ScrollView
            stickyHeaderIndices={[0]}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        >
            <View collapsable={false} style={{ backgroundColor: p.base, paddingBottom: 8 }}>
                {bases.length > 8 ? (
                    <View style={{ marginHorizontal: 16, height: 44, borderRadius: 14, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 13, paddingRight: 4, backgroundColor: p.fill1 }}>
                        <Search size={18} color={p.fg3} strokeWidth={2} />
                        <TextInput
                            ref={field}
                            onChangeText={setQ}
                            placeholder="Find a branch"
                            placeholderTextColor={p.fg3}
                            autoCorrect={false}
                            autoCapitalize="none"
                            returnKeyType="search"
                            style={{ flex: 1, color: p.fg, fontSize: 16, height: 44 }}
                        />
                        {q ? (
                            <Tap
                                accessibilityRole="button"
                                accessibilityLabel="Clear"
                                onPress={() => {
                                    field.current?.clear();
                                    setQ("");
                                }}
                                style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
                            >
                                <View style={{ width: 21, height: 21, borderRadius: 10.5, backgroundColor: p.fill3, alignItems: "center", justifyContent: "center" }}>
                                    <X size={13} color={p.fg2} strokeWidth={2.5} />
                                </View>
                            </Tap>
                        ) : null}
                    </View>
                ) : null}
            </View>
            {!bases.length ? (
                <T v="small" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
                    No branches to compare with
                </T>
            ) : !rows.length ? (
                <T v="small" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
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
                        style={{ flexDirection: "row", alignItems: "center", gap: 12, marginHorizontal: 8, marginBottom: 2, paddingHorizontal: 12, minHeight: 50, borderRadius: radius.row, backgroundColor: b.key === current ? p.accentSoft : undefined }}
                    >
                        <T v="row" mono numberOfLines={1} style={{ flex: 1 }}>
                            {b.name}
                        </T>
                        {b.key === current ? <Check size={18} color={p.accentText} strokeWidth={2.5} /> : null}
                    </Tap>
                ))
            )}
            {rows.length > BASES_SHOWN ? (
                <T v="small" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 12 }}>
                    {rows.length - BASES_SHOWN} more: type to find them
                </T>
            ) : null}
        </ScrollView>
        </Screen>
    );
}
