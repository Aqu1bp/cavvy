// A finished turn's changes card, as the desktop's under a turn (gui/src/components/TurnView.tsx ChangesCard): what
// the turn changed, from the server's record of it (its snapshot: shell, git and sub-agents' changes too, net), and
// where: its own folder's files, another worktree's, or a row per place with who worked there. Until the server
// answers, or where it can't (an older one, a turn with no snapshot), the turn's own edits, as before. What it shows
// is decided by gui/src/lib/turn-card.ts, as the desktop decides it; the answer comes from turn-answers.ts.

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import type { Turn, TurnPlace } from "@shared/protocol";
import { plural } from "../../../gui/src/lib/format";
import { FILES_SHOWN, listsLeftWork, placeReviewable, turnCard, worktreeTitle, type CardFile, type TurnAnswer } from "../../../gui/src/lib/turn-card";
import { PLACES_SHOWN, WHO_NAMED, placeName, placeSub, placesTotal, workers, type PlaceRow, type Worker } from "../../../gui/src/lib/turn-places";
import { agentProvider } from "../../../gui/src/lib/agent-marks";
import { keyOf, machineById, peekSession, rowByKey, splitKey, type LiveSession } from "../state/app";
import type { MachineStatus } from "../state/machine";
import { Store, useStore } from "../state/store";
import { Arrive } from "../transcript/motion";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { Tile } from "../ui/Choice";
import { ProviderIcon } from "../ui/ProviderIcon";
import { hairline, radius, usePalette } from "../ui/theme";
import { AlertTriangle, ChevronRight, FileDiff, Folder, FolderGit2 } from "../ui/icons";
import { changedOutside, countsText } from "./changes";
import { Counts } from "./FileRow";
import { answerKey, IGNORE_WHITESPACE, lastEnded, turnAnswers } from "./turn-answers";

const OFF = new Store<MachineStatus>({ phase: "off", attempt: 0 });
const NONE = new Store<LiveSession>({ loading: true });
/** A turn mounted for less than this (flung past) isn't asked about. */
const SETTLE_MS = 250;

/**
 * The server's answer for the turn: asked once it's been on screen (or near it) a moment, kept for the session's turn;
 * asked again when it lists work a later turn may have moved (as each later turn ends, after a commit or a push from
 * here), and once more when an answer cut short came while the session was working.
 */
function useTurnAnswer(sessionKey: string, turn: Turn, busy: boolean): TurnAnswer | undefined {
    const s = peekSession(sessionKey);
    const machine = machineById(splitKey(sessionKey).machineId);
    const open = useStore(machine?.status ?? OFF, (st) => st.phase === "open");
    const outside = useStore(changedOutside(sessionKey));
    const ended = useStore(s?.store ?? NONE, (x) => lastEnded(x.view?.turns ?? []));
    const snapshotId = turn.snapshotId;
    const [left, setLeft] = useState(false);
    const [again, setAgain] = useState(0);
    const key = snapshotId === undefined ? undefined : answerKey(sessionKey, snapshotId, left ? { ended, outside } : undefined);
    const [shown, setShown] = useState<TurnAnswer | undefined>(() => (key ? turnAnswers.keptFor(key) : undefined));
    useEffect(() => {
        if (!key || snapshotId === undefined || !s || !open) return;
        const kept = turnAnswers.keptFor(key);
        if (kept) return void setShown(kept);
        let on = true;
        const t = setTimeout(() => {
            void turnAnswers
                .get(key, snapshotId, (id) => s.machine.call("session.gitChanges", { id: s.id, scope: "turn", turnId: id, summary: true, ignoreWhitespace: IGNORE_WHITESPACE }))
                .then((a) => {
                    // A failed answer doesn't take the place of what the same turn's card showed: the card doesn't come and go.
                    if (on) setShown((was) => (a.error && was && !was.error ? was : a));
                });
        }, SETTLE_MS);
        return () => {
            on = false;
            clearTimeout(t);
        };
    }, [key, snapshotId, s, open, again]);
    useEffect(() => {
        if (shown && !shown.error) setLeft(listsLeftWork(shown));
    }, [shown]);
    // Once, with the session idle: whether the answer came before or after it went idle.
    const askedAgain = useRef(false);
    useEffect(() => {
        if (!busy && shown?.incomplete && !askedAgain.current) {
            askedAgain.current = true;
            setAgain((n) => n + 1);
        }
    }, [busy, shown]);
    return shown;
}

export const TurnChanges = memo(function TurnChanges({ turn, sessionKey, cwd, busy }: { turn: Turn; sessionKey: string; cwd: string; busy: boolean }) {
    const p = usePalette();
    const answer = useTurnAnswer(sessionKey, turn, busy);
    const { machineId } = splitKey(sessionKey);
    const home = machineById(machineId)?.hello?.homeDir;
    const card = useMemo(() => turnCard({ turn, cwd, answer, home, titleOf: (id) => rowByKey(keyOf(machineId, id))?.title }), [turn, cwd, answer, home, machineId]);
    const store = peekSession(sessionKey)?.store ?? NONE;
    const agents = useStore(store, (x) => x.view?.agents);
    const own = useStore(store, (x) => x.view?.state.model?.provider);
    const branch = useStore(store, (x) => x.view?.state.branch);
    const places = card.part === "places" ? card.places : undefined;
    const who = useMemo(() => (places ? workers(places, { turnId: turn.id, agents, blocks: turn.blocks, home, provider: (a) => agentProvider(a, own, agents), own }) : undefined), [places, turn, agents, home, own]);
    const [allPlaces, setAllPlaces] = useState(false);
    if (!card.shown || !card.part) return null;

    // Its own folder's files: the turn's recorded changes (they stay the turn's whatever comes after), or, with no answer
    // to go on, what's uncommitted now, as the desktop's Review changes does.
    const reviewTurn = () => router.push({ pathname: "/changes", params: { key: sessionKey, ...(card.ok && turn.snapshotId !== undefined ? { turn: String(turn.snapshotId) } : {}) } });
    // Another worktree: what the turn did there (a worktree it was already in), or its branch.
    const reviewPlace = (place: TurnPlace) => router.push({ pathname: "/changes", params: { key: sessionKey, worktree: place.path, ...(place.from && turn.snapshotId !== undefined ? { turn: String(turn.snapshotId) } : {}) } });

    let body: React.ReactNode;
    if (card.part === "files" || card.part === "none") {
        const none = card.part === "none";
        body = (
            <Head
                icon={<FileDiff size={19} color={p.fg2} strokeWidth={2} />}
                title={none ? "No changed files" : card.title}
                counts={none ? undefined : card.total}
                line={none ? undefined : fileNames(card.files)}
                // Edits only where Git doesn't look: no view of them to review.
                onPress={!none && !card.editsOnly ? reviewTurn : undefined}
            />
        );
    } else if (card.part === "worktree") {
        const one = card.places[0]!;
        const top = one.top ?? [];
        const more = (one.files ?? 0) - top.length;
        const names = top.map((f) => f.path.slice(f.path.lastIndexOf("/") + 1)).join(", ") + (more > 0 && top.length ? `, ${plural(more, "more")}` : "");
        const line = [one.branch ?? placeName(one), one.commits ? plural(one.commits, "commit") : "", names].filter(Boolean).join(" · ");
        body = <Head icon={<FolderGit2 size={19} color={p.fg2} strokeWidth={2} />} title={worktreeTitle(one)} counts={one.files !== undefined ? one : undefined} line={line} onPress={placeReviewable(one) ? () => reviewPlace(one) : undefined} />;
    } else {
        const total = placesTotal(card.rows);
        const rows = allPlaces ? card.rows : card.rows.slice(0, PLACES_SHOWN);
        body = (
            <View style={{ borderRadius: radius.card, borderWidth: hairline, borderColor: p.cardStroke, backgroundColor: p.card, overflow: "hidden" }}>
                <View accessible accessibilityLabel={[`Changes in ${card.rows.length} places`, plural(total.files, "file"), countsText(total.added, total.removed)].filter(Boolean).join(", ")} style={{ flexDirection: "row", alignItems: "baseline", gap: 9, paddingTop: 12, paddingBottom: 8, paddingHorizontal: 14 }}>
                    <T weight="600" style={{ fontSize: 15.5, lineHeight: 21 }}>
                        Changes in {card.rows.length} places
                    </T>
                    <T v="meta" tone="fg3">
                        {plural(total.files, "file")}
                    </T>
                    <Counts added={total.added} removed={total.removed} v="code" mono />
                </View>
                {rows.map((r) => (
                    <PlaceLine key={r.own ? "own" : r.place.path} r={r} branch={branch} folk={r.own ? [] : (who?.get(r.place.path) ?? [])} reviewable={r.own ? !card.editsOnly : placeReviewable(r.place as TurnPlace)} onPress={() => (r.own ? reviewTurn() : reviewPlace(r.place as TurnPlace))} />
                ))}
                {card.rows.length > PLACES_SHOWN ? (
                    <Tap accessibilityRole="button" onPress={() => setAllPlaces(!allPlaces)} style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 14, borderTopWidth: hairline, borderTopColor: p.line }}>
                        <T v="small" weight="600" tone="accentText">
                            {allPlaces ? "Show fewer" : plural(card.rows.length - PLACES_SHOWN, "more place")}
                        </T>
                    </Tap>
                ) : null}
            </View>
        );
    }
    return (
        <Arrive>
            <View style={{ gap: 6 }}>
                {body}
                {card.setAside ? (
                    <T v="sub" tone="fg3" style={{ paddingHorizontal: 2 }}>
                        {card.setAside}
                    </T>
                ) : null}
                {card.shared ? <Note text={card.shared} /> : null}
                {card.incomplete ? <Note text={card.incomplete.text} detail={card.incomplete.detail} /> : null}
            </View>
        </Arrive>
    );
});

/** The files' names, in a line: the first few, then how many more. */
function fileNames(files: readonly CardFile[]): string {
    const named = files.slice(0, FILES_SHOWN).map((f) => f.path.slice(f.path.lastIndexOf("/") + 1));
    return named.join(", ") + (files.length > FILES_SHOWN ? `, ${plural(files.length - FILES_SHOWN, "more")}` : "");
}

/** The card as one line to tap: what changed, its counts, and the names under it. Not to tap: nothing to review. */
function Head({ icon, title, counts, line, onPress }: { icon: React.ReactNode; title: string; counts?: { added?: number; removed?: number }; line?: string; onPress?: () => void }) {
    const p = usePalette();
    const inner = (
        <>
            <Tile>{icon}</Tile>
            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <View style={{ flexDirection: "row", alignItems: "baseline", gap: 9 }}>
                    <T weight="600" numberOfLines={1} style={{ flexShrink: 1, fontSize: 15.5, lineHeight: 21 }}>
                        {title}
                    </T>
                    {counts ? <Counts added={counts.added} removed={counts.removed} v="code" mono /> : null}
                </View>
                {line ? (
                    <T mono tone="fg3" numberOfLines={1} style={{ fontSize: 12.5, lineHeight: 17 }}>
                        {line}
                    </T>
                ) : null}
            </View>
            {onPress ? <ChevronRight size={18} color={p.fg4} strokeWidth={2} /> : null}
        </>
    );
    const style = { flexDirection: "row" as const, alignItems: "center" as const, gap: 12, paddingVertical: 12, paddingLeft: 12, paddingRight: 10, borderRadius: radius.card, borderWidth: hairline, borderColor: p.cardStroke, backgroundColor: p.card };
    const label = [title, counts ? countsText(counts.added, counts.removed) : undefined, line].filter(Boolean).join(", ");
    return onPress ? (
        <Tap accessibilityRole="button" accessibilityLabel={label} accessibilityHint="Shows the changes" onPress={onPress} style={style}>
            {inner}
        </Tap>
    ) : (
        <View accessible accessibilityLabel={label} style={style}>
            {inner}
        </View>
    );
}

/** A place the turn worked in: this folder or another worktree, its branch, who worked there, its files and counts. */
function PlaceLine({ r, branch, folk, reviewable, onPress }: { r: PlaceRow; branch?: string; folk: Worker[]; reviewable: boolean; onPress: () => void }) {
    const p = usePalette();
    const name = r.own ? "This folder" : placeName(r.place as TurnPlace);
    const sub = r.own ? branch : placeSub(r.place as TurnPlace);
    const files = r.place.files;
    const named = folk.slice(0, WHO_NAMED);
    const label = [name, sub, folk.map((w) => w.label).join(", "), files !== undefined ? plural(files, "file") : undefined, countsText(r.place.added, r.place.removed)].filter(Boolean).join(", ");
    const inner = (
        <>
            {r.own ? <Folder size={17} color={p.fg2} strokeWidth={2} /> : <FolderGit2 size={17} color={p.fg2} strokeWidth={2} />}
            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <T v="row" weight="500" numberOfLines={1} style={{ fontSize: 15 }}>
                    {name}
                </T>
                {sub || named.length ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        {sub ? (
                            <T mono tone="fg3" numberOfLines={1} style={{ flexShrink: 1, fontSize: 12.5, lineHeight: 17 }}>
                                {sub}
                            </T>
                        ) : null}
                        {named.map((w) => (
                            <View key={w.id} style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 1 }}>
                                {w.provider ? <ProviderIcon id={w.provider} size={11} /> : null}
                                <T v="meta" tone="fg3" numberOfLines={1}>
                                    {w.label}
                                </T>
                            </View>
                        ))}
                        {folk.length > WHO_NAMED ? (
                            <T v="meta" tone="fg3">
                                +{folk.length - WHO_NAMED}
                            </T>
                        ) : null}
                    </View>
                ) : null}
            </View>
            <View style={{ alignItems: "flex-end", gap: 1 }}>
                {files !== undefined ? (
                    <T v="meta" tone="fg3">
                        {plural(files, "file")}
                    </T>
                ) : null}
                <Counts added={r.place.added} removed={r.place.removed} />
            </View>
            {reviewable ? <ChevronRight size={16} color={p.fg4} strokeWidth={2} /> : <View style={{ width: 16 }} />}
        </>
    );
    const style = { flexDirection: "row" as const, alignItems: "center" as const, gap: 10, minHeight: 52, paddingVertical: 8, paddingLeft: 14, paddingRight: 10, borderTopWidth: hairline, borderTopColor: p.line };
    return reviewable ? (
        <Tap feedback="fill" hitSlop={0} accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={style}>
            {inner}
        </Tap>
    ) : (
        <View accessible accessibilityLabel={label} style={style}>
            {inner}
        </View>
    );
}

/** A caution under the card: others worked there too, or what the snapshot left out (`detail`: why, read out). */
function Note({ text, detail }: { text: string; detail?: string }) {
    const p = usePalette();
    return (
        <View accessible accessibilityLabel={detail ? `${text}. ${detail}` : text} style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingHorizontal: 2 }}>
            <AlertTriangle size={13} color={p.warn} strokeWidth={2.2} style={{ marginTop: 3 }} />
            <T v="sub" tone="fg2" style={{ flex: 1 }}>
                {text}
            </T>
        </View>
    );
}
