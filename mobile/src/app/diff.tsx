// One changed file, full screen: its lines added and taken away, with their
// numbers, from the Changes sheet's list (the desktop's diff reader, one file
// at a time). The file's name and folder float at the top; under the thumb, the
// previous and next file of the same list. Lines wrap, so nothing hides off the
// screen's edge. A file whose lines didn't come with the list is asked for by
// itself, as the desktop does.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import type { DiffLine } from "@shared/protocol";
import { nameOf } from "../../../gui/src/lib/inspector";
import { machineById, openSession, splitKey, type OpenSession } from "../state/app";
import type { MachineStatus } from "../state/machine";
import { Store, useStore } from "../state/store";
import { fileKey, listing, load, loadFile, type Place, type Row, type Scope } from "../git/changes";
import { Counts, fileDetail } from "../git/FileRow";
import { Button } from "../ui/Button";
import { lift } from "../ui/Glass";
import { markShown } from "../ui/perf";
import { Capsule, CapsuleButton, Round, ROUND } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { TopFade } from "../ui/TopFade";
import { font, hairline, usePalette, type Palette } from "../ui/theme";
import { ChevronLeft, ChevronRight, X } from "../ui/icons";

const IDLE = new Store<MachineStatus>({ phase: "off", attempt: 0 });
const SCOPES: Scope[] = ["uncommitted", "branch", "last-turn", "turn", "cavvy"];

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
        <Screen style={{ alignItems: "center", justifyContent: "center", gap: 14, paddingHorizontal: 28 }}>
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

/** A row of the diff: a line, or the gap between two of its parts. */
type DRow = { gap: true; at: number } | { gap?: undefined; l: DiffLine };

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
        f.hunks.forEach((h, hi) => {
            if (hi > 0 || h.oldStart > 1) out.push({ gap: true, at: h.newStart });
            for (const line of h.lines) out.push({ l: line });
        });
        return out;
    }, [f]);
    // The numbers' column, as wide as the longest number in the file.
    const gutter = useMemo(() => {
        let most = 0;
        for (const r of rows) if (!r.gap) most = Math.max(most, r.l.a ?? 0, r.l.b ?? 0);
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

    const header = insets.top + 6 + ROUND + 8;
    const nav = files.length > 1 && i >= 0;
    const note = (text: string) => (
        <T v="small" tone="fg3" selectable style={{ paddingHorizontal: 20, paddingTop: 8 }}>
            {text}
        </T>
    );

    let empty: React.ReactNode = null;
    if (!l.answer && !connected) return <Away text={`${machine?.name ?? "Its machine"} isn't connected.`} />;
    if (!l.answer && l.error) return <Away text={l.error} onRetry={() => void load(s, place)} />;
    if (!l.answer) empty = <ActivityIndicator color={p.fg3} style={{ padding: 40 }} />;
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
                <ActivityIndicator color={p.fg3} style={{ padding: 40 }} />
            );
    else if (f?.note) empty = note(f.note);
    else if (f && !f.hunks.length) empty = note("No lines changed.");

    return (
        <Screen>
            <FlatList
                ref={list}
                data={rows}
                renderItem={renderItem}
                keyExtractor={(_, n) => String(n)}
                contentContainerStyle={{ paddingTop: header, paddingBottom: insets.bottom + (nav ? ROUND + 28 : 24) }}
                ListEmptyComponent={empty ? <>{empty}</> : undefined}
                ListFooterComponent={f?.truncated ? note("The rest of this diff is too long to show here.") : undefined}
                initialNumToRender={40}
                maxToRenderPerBatch={40}
                windowSize={11}
                removeClippedSubviews
            />
            <TopFade height={header + 24} solid={header - 8} />
            <View style={{ position: "absolute", top: insets.top + 6, left: 16, right: 16, height: ROUND, flexDirection: "row", alignItems: "center", gap: 10 }}>
                <Round accessibilityLabel="Close" onPress={() => router.back()}>
                    <X size={21} color={p.fg} strokeWidth={2} />
                </Round>
                <View style={{ flex: 1, alignItems: "center" }}>
                    {shown || file ? (
                        <View
                            accessibilityRole="header"
                            style={[
                                {
                                    maxWidth: "100%",
                                    height: ROUND,
                                    borderRadius: ROUND / 2,
                                    paddingHorizontal: 20,
                                    justifyContent: "center",
                                    alignItems: "center",
                                    backgroundColor: p.ctl,
                                    borderWidth: hairline,
                                    borderColor: p.ctlStroke,
                                },
                                lift(p, 2),
                            ]}
                        >
                            <T v="small" weight="600" numberOfLines={1}>
                                {nameOf(shown?.path ?? file)}
                            </T>
                            {shown ? (
                                <T v="tiny" tone="fg3" numberOfLines={1} style={{ fontSize: 12.5 }}>
                                    {fileDetail(shown)}
                                    {fileDetail(shown) && (shown.added || shown.removed) ? "  " : ""}
                                    <Counts v="tiny" added={shown.added} removed={shown.removed} />
                                </T>
                            ) : null}
                        </View>
                    ) : null}
                </View>
                <View style={{ width: ROUND }} />
            </View>
            {nav ? (
                <View style={{ position: "absolute", bottom: insets.bottom + 10, left: 0, right: 0, alignItems: "center" }} pointerEvents="box-none">
                    <Capsule>
                        <CapsuleButton accessibilityLabel="Previous file" disabled={i <= 0} onPress={() => go(files[i - 1])}>
                            <ChevronLeft size={22} color={i <= 0 ? p.fg4 : p.fg} strokeWidth={2.1} />
                        </CapsuleButton>
                        <T v="sub" tone="fg2" style={{ minWidth: 64, textAlign: "center" }}>
                            {i + 1} of {files.length}
                        </T>
                        <CapsuleButton accessibilityLabel="Next file" disabled={i >= files.length - 1} onPress={() => go(files[i + 1])}>
                            <ChevronRight size={22} color={i >= files.length - 1 ? p.fg4 : p.fg} strokeWidth={2.1} />
                        </CapsuleButton>
                    </Capsule>
                </View>
            ) : null}
        </Screen>
    );
}

const DiffRow = memo(function DiffRow({ r, gutter, p }: { r: DRow; gutter: number; p: Palette }) {
    if (r.gap)
        return (
            <View
                accessibilityLabel={`Line ${r.at}`}
                style={{ height: 26, justifyContent: "center", backgroundColor: p.well, borderTopWidth: hairline, borderBottomWidth: hairline, borderColor: p.wellStroke, marginVertical: 4 }}
            >
                <Text style={{ width: gutter, textAlign: "right", paddingRight: 8, color: p.fg4, fontFamily: font.mono, fontSize: 12 }}>⋯</Text>
            </View>
        );
    const l = r.l;
    const bg = l.t === "add" ? p.addBg : l.t === "del" ? p.delBg : undefined;
    const fg = l.t === "add" ? p.addFg : l.t === "del" ? p.delFg : p.fg2;
    return (
        <View style={{ flexDirection: "row", backgroundColor: bg }}>
            <Text style={{ width: gutter, textAlign: "right", paddingRight: 8, color: p.fg4, fontFamily: font.mono, fontSize: 11, lineHeight: 19 }}>{(l.t === "del" ? l.a : (l.b ?? l.a)) ?? ""}</Text>
            <Text selectable style={{ flex: 1, paddingRight: 14, color: fg, fontFamily: font.mono, fontSize: 12.5, lineHeight: 19 }}>
                {l.t === "add" ? "+ " : l.t === "del" ? "− " : "  "}
                {l.text}
            </Text>
        </View>
    );
});
