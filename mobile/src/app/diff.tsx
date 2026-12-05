// One changed file, full screen: its lines added and taken away, with their
// numbers, from the Changes sheet's list (the desktop's diff reader, one file
// at a time). The file's name and folder float at the top; under the thumb, the
// previous and next file of the same list. Lines wrap, so nothing hides off the
// screen's edge. A file whose lines didn't come with the list is asked for by
// itself, as the desktop does.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Text, View } from "react-native";
import { Loading } from "../ui/Loading";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import type { DiffLine } from "@shared/protocol";
import { nameOf } from "../../../gui/src/lib/inspector";
import { machineById, openSession, splitKey, type OpenSession } from "../state/app";
import type { MachineStatus } from "../state/machine";
import { Store, useStore } from "../state/store";
import { fileKey, listing, load, loadFile, type Place, type Row, type Scope } from "../git/changes";
import { pieceDiffs, SINCE } from "../../../gui/src/lib/review-stack";
import { Counts, fileDetail, PieceLabel } from "../git/FileRow";
import { Button } from "../ui/Button";
import { DiffLineRow } from "../ui/Diff";
import { NAV, NavBar } from "../ui/NavBar";
import { markShown } from "../ui/perf";
import { CapsuleButton } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { font, hairline, usePalette, type Palette } from "../ui/theme";
import { ChevronLeft, ChevronRight, X } from "../ui/icons";

const IDLE = new Store<MachineStatus>({ phase: "off", attempt: 0 });
const SCOPES: Scope[] = ["session", "uncommitted", "branch", "last-turn", "turn", "cavvy"];

export default function DiffScreen() {
    const q = useLocalSearchParams<{ key: string; scope?: string; file?: string; base?: string; turn?: string; worktree?: string }>();
    const sessionKey = decodeURIComponent(q.key ?? "");
    const s = useMemo(() => openSession(sessionKey), [sessionKey]);
    useEffect(() => markShown("diff"), []);
    const place = useMemo<Place>(
        () => ({
            scope: SCOPES.includes(q.scope as Scope) ? (q.scope as Scope) : "uncommitted",
            ...(q.base ? { base: q.base } : {}),
            ...(q.turn ? { turnId: Number(q.turn) } : {}),
            ...(q.worktree ? { worktree: q.worktree } : {}),
        }),
        [q.scope, q.base, q.turn, q.worktree],
    );
    if (!s) return <Away text="This session's machine isn't connected" />;
    return <Reader s={s} place={place} file={q.file ?? ""} />;
}

/** Nothing to read here, and why: with the way out, since there's no list under it. */
function Away({ text, onRetry }: { text: string; onRetry?: () => void }) {
    return (
        <Screen style={{ alignItems: "center", justifyContent: "center", gap: 14, paddingHorizontal: 44 }}>
            <T v="small" tone="fg3" style={{ textAlign: "center" }} selectable>
                {text}
            </T>
            <View style={{ flexDirection: "row", gap: 10 }}>
                {onRetry ? <Button label="Try again" onPress={onRetry} /> : null}
                <Button label="Back" onPress={() => router.back()} />
            </View>
        </Screen>
    );
}

/** A row of the diff: a line, the gap between two of its parts, or the label over one of its pieces. */
type DRow = { gap: true; at: number } | { gap?: undefined; piece: string; added: number; removed: number; note?: string } | { gap?: undefined; piece?: undefined; l: DiffLine };

function Reader({ s, place, file }: { s: OpenSession; place: Place; file: string }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const machine = machineById(splitKey(s.key).machineId);
    const connected = useStore(machine?.status ?? IDLE, (x) => x.phase === "open");
    const st = useMemo(() => listing(s.key, place), [s, place]);
    const l = useStore(st);
    // Opened without its list at hand (it was let go of meanwhile): asked for again.
    useEffect(() => {
        if (!st.get().answer && connected) void load(s, place);
    }, [st, connected]);
    const files = l.answer?.files ?? [];
    const i = files.findIndex((f) => fileKey(f) === file);
    const listed = i >= 0 ? files[i] : undefined;

    // Its lines, when the list's reply left them out: asked for once shown, and again for each new listing (the file
    // may have changed even if its counts didn't). What was there stays while the new one comes.
    const [full, setFull] = useState<{ key: string; file?: Row; error?: string }>();
    const [again, setAgain] = useState(0);
    useEffect(() => {
        if (!listed?.deferred) return;
        let live = true;
        const k = fileKey(listed);
        setFull((was) => (was?.key === k && !was.error ? was : undefined));
        loadFile(s, place, listed)
            .then((got) => live && setFull({ key: k, file: got && !got.deferred ? got : undefined, error: got ? (got.deferred ? "Couldn't load this diff." : undefined) : "No longer changed" }))
            .catch((e: Error) => live && setFull({ key: k, error: e.message || "Couldn't load this diff." }));
        return () => {
            live = false;
        };
    }, [listed, again]);
    const f: Row | undefined = listed?.deferred ? (full?.key === file ? full.file : undefined) : listed;
    const shown = f ?? listed;

    const rows = useMemo<DRow[]>(() => {
        if (!f) return [];
        const out: DRow[] = [];
        const lines = (hunks: Row["hunks"]) =>
            hunks.forEach((h, hi) => {
                if (hi > 0 || h.oldStart > 1) out.push({ gap: true, at: h.newStart });
                for (const line of h.lines) out.push({ l: line });
            });
        // Kept apart, each under its label, as the desktop's reader draws them.
        const pieces = pieceDiffs(f);
        if (pieces)
            for (const pc of pieces) {
                out.push({ piece: pc.label, added: pc.diff.added, removed: pc.diff.removed, ...(pc.diff.note ? { note: pc.diff.note } : {}) });
                lines(pc.diff.hunks);
            }
        else lines(f.hunks);
        return out;
    }, [f]);
    // The numbers' column, as wide as the longest number in the file.
    const gutter = useMemo(() => {
        let most = 0;
        for (const r of rows) if ("l" in r) most = Math.max(most, r.l.a ?? 0, r.l.b ?? 0);
        return String(most).length * 7.3 + 14;
    }, [rows]);

    const go = (to: Row | undefined) => {
        if (!to) return;
        void Haptics.selectionAsync().catch(() => undefined);
        router.setParams({ file: fileKey(to) });
    };
    const renderItem = useCallback(({ item }: { item: DRow }) => <DiffRow r={item} gutter={gutter} p={p} />, [gutter, p]);
    // Another file: from its top.
    const list = useRef<FlatList<DRow>>(null);
    useEffect(() => list.current?.scrollToOffset({ offset: 0, animated: false }), [file]);

    const header = insets.top + NAV + hairline;
    const nav = files.length > 1 && i >= 0;
    const note = (text: string) => (
        <T v="small" tone="fg3" selectable style={{ paddingHorizontal: 20, paddingTop: 8 }}>
            {text}
        </T>
    );

    let empty: React.ReactNode = null;
    if (!l.answer && !connected) return <Away text={`${machine?.name ?? "Its machine"} isn't connected.`} />;
    if (!l.answer && l.error) return <Away text={l.error} onRetry={() => void load(s, place)} />;
    if (!l.answer) empty = <Loading color={p.fg3} style={{ padding: 40 }} />;
    else if (!listed) empty = note("No longer changed.");
    else if (listed.deferred && !f)
        empty =
            full?.key === file && full.error ? (
                <View style={{ paddingHorizontal: 20, paddingTop: 8, gap: 14, alignItems: "flex-start" }}>
                    <T v="small" tone="fg3" selectable>
                        {full.error}
                    </T>
                    <Button label="Try again" onPress={() => setAgain((n) => n + 1)} />
                </View>
            ) : (
                <Loading color={p.fg3} style={{ padding: 40 }} />
            );
    else if (f?.note && !f.pieces?.length) empty = note(f.note);
    else if (f && !f.hunks.length) empty = note("No lines changed.");

    return (
        <Screen>
            <FlatList
                ref={list}
                data={rows}
                renderItem={renderItem}
                keyExtractor={(_, n) => String(n)}
                contentContainerStyle={{ paddingTop: header, paddingBottom: insets.bottom + (nav ? 44 + 28 : 24) }}
                ListEmptyComponent={empty ? <>{empty}</> : undefined}
                ListFooterComponent={f?.truncated ? note("The rest of this diff is too long to show here.") : undefined}
                initialNumToRender={40}
                maxToRenderPerBatch={40}
                windowSize={11}
                removeClippedSubviews
            />
            <View style={{ position: "absolute", top: 0, left: 0, right: 0 }}>
                <NavBar
                    close
                    line
                    title={
                        <T mono weight="600" numberOfLines={1} ellipsizeMode="head" accessibilityRole="header" style={{ fontSize: 15, lineHeight: 22 }}>
                            {nameOf(shown?.path ?? file)}
                        </T>
                    }
                    sub={
                        shown ? (
                            <>
                                <T v="meta" tone="fg3" numberOfLines={1} style={{ flexShrink: 1 }}>
                                    {fileDetail(shown)}
                                </T>
                                {shown.since ? (
                                    <T v="meta" weight="600" tone="warn" numberOfLines={1}>
                                        {SINCE[shown.since]}
                                    </T>
                                ) : null}
                                <Counts added={shown.added} removed={shown.removed} />
                            </>
                        ) : undefined
                    }
                />
            </View>
            {nav ? (
                <View style={{ position: "absolute", bottom: 0, left: 0, right: 0, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 8, paddingTop: 6, paddingBottom: insets.bottom + 2, backgroundColor: p.base, borderTopWidth: hairline, borderTopColor: p.line }}>
                    <CapsuleButton accessibilityLabel="Previous file" disabled={i <= 0} onPress={() => go(files[i - 1])}>
                        <ChevronLeft size={24} color={i <= 0 ? p.fg4 : p.fg} strokeWidth={2} />
                    </CapsuleButton>
                    <T v="small" tone="fg2" style={{ fontVariant: ["tabular-nums"] }}>
                        {i + 1} of {files.length}
                    </T>
                    <CapsuleButton accessibilityLabel="Next file" disabled={i >= files.length - 1} onPress={() => go(files[i + 1])}>
                        <ChevronRight size={24} color={i >= files.length - 1 ? p.fg4 : p.fg} strokeWidth={2} />
                    </CapsuleButton>
                </View>
            ) : null}
        </Screen>
    );
}

const DiffRow = memo(function DiffRow({ r, p }: { r: DRow; gutter: number; p: Palette }) {
    if ("piece" in r && r.piece !== undefined)
        return (
            <View>
                <PieceLabel label={r.piece} added={r.added} removed={r.removed} p={p} />
                {r.note ? (
                    <T v="small" tone="fg3" style={{ paddingHorizontal: 16, paddingVertical: 6 }}>
                        {r.note}
                    </T>
                ) : null}
            </View>
        );
    if (!("l" in r))
        return (
            <View accessibilityLabel={`Line ${r.at}`} style={{ backgroundColor: p.well, paddingVertical: 4 }}>
                <View style={{ backgroundColor: p.fill1, paddingVertical: 3, paddingLeft: 73 }}>
                    <T mono tone="fg3" style={{ fontSize: 11.5, lineHeight: 16 }}>
                        Line {r.at}
                    </T>
                </View>
            </View>
        );
    return (
        <View style={{ backgroundColor: p.well }}>
            <DiffLineRow l={r.l} p={p} both />
        </View>
    );
});
