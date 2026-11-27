// A turn: what you said, at the right in a bubble; what the agent said,
// straight on the page. Its work is a line that opens the steps in a sheet: one
// line for a finished turn ("Worked for 2m 5s", above its reply, with what it
// said on the way folded in), one per run while it's going, under which a live
// line says what's under way now. The time goes over a turn after a pause.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { router } from "expo-router";
import * as Clipboard from "expo-clipboard";
import { View } from "react-native";
import type { NoticeBlock, SessionState, TextBlock, Turn } from "@shared/protocol";
import { liveLine, workedLabel, workSegments, type Seg } from "../../../gui/src/lib/live-line";
import { errorParts, hasErrorCard, noticeKind, plainOf, quietBlocks, quietWake, shownBlocks, switchLine, warnParts, COMPACTED_LABEL } from "../../../gui/src/lib/notices";
import { groupBlocks, type Item } from "./group";
import { Markdown } from "./Markdown";
import { Spinner } from "./Spinner";
import { picturedOf, ToolRow, WorkLine } from "./Work";
import { Arrive, Grow, rise, useFlowing } from "./motion";
import { summarize } from "../../../gui/src/lib/run-summary";
import { isLive } from "../../../gui/src/lib/tool-words";
import { say } from "../state/app";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { AlertCircle, AlertTriangle, Copy } from "../ui/icons";
import { PromptHold } from "../control/PromptHold";
import { PromptPics } from "../images/Thumbs";
import { ImageSource } from "../images/ReplyImage";
import { TurnChanges } from "../git/TurnChanges";
import { PlanCard } from "../plans/PlanCard";
import { Marked } from "../find/marks";

const END_TEXT: Partial<Record<Turn["status"], string>> = {
    aborted: "Stopped",
    error: "Stopped with an error",
    denied: "Stopped after a declined tool call",
    max_turns: "Stopped at the turn limit",
    blocked: "Blocked by a hook",
};

export interface TurnProps {
    turn: Turn;
    state: SessionState;
    last: boolean;
    held: boolean;
    sessionKey: string;
    /** When the turn before it started: a line with the time goes between them when it's a while before, or another day. */
    prevAt?: number;
}

export const TurnView = memo(function TurnView({ turn, state, last, held, sessionKey, prevAt }: TurnProps) {
    const running = turn.status === "running";
    const quiet = quietWake(turn.prompt);
    const items = useMemo(() => groupBlocks(quietBlocks(shownBlocks(turn.blocks), quiet, last)), [turn.blocks, quiet, last]);
    const segs = useMemo(() => workSegments(items), [items]);
    const live = running && last && state.busy;
    const foldable = !running && !held;
    const hasWork = segs.some((s) => s.kind === "work");
    // What folds into the turn's line once it's done: its runs of work, and what it said on the way.
    const folded = useMemo(() => segs.flatMap((s) => (s.kind === "work" ? s.items : s.interim ? [s.item] : [])), [segs]);
    const foldedTools = useMemo(() => folded.flatMap((it) => (it.kind === "activity" ? it.tools : [])), [folded]);
    const line = live ? liveLine({ blocks: turn.blocks, activity: state.activity, interactions: state.interactions, showThinking: true }) : undefined;
    const worked = workedLabel(turn.startedAt, turn.endedAt);
    const end = foldable && turn.prompt ? END_TEXT[turn.status] : undefined;
    const failed = useMemo(() => turn.blocks.some((b) => b.t === "tool" && (b.status === "error" || b.status === "denied")), [turn.blocks]);
    // What it answered, to copy: what it said after its work (the segments that don't fold away).
    const reply = foldable ? segs.flatMap((sg) => (sg.kind === "item" && !sg.interim && sg.item.kind === "block" && sg.item.block.t === "text" ? [sg.item.block.text.trim()] : [])).filter(Boolean).join("\n\n") : "";
    // A reply that flowed in while you watched gets its copy button once all of it is out.
    const wasLive = useRef(false);
    if (live) wasLive.current = true;
    const [caughtUp, setCaughtUp] = useState(false);
    if (live && caughtUp) setCaughtUp(false);
    const settled = useCallback(() => setCaughtUp(true), []);
    const lastWords = useMemo(() => {
        for (let i = segs.length - 1; i >= 0; i--) {
            const sg = segs[i]!;
            if (sg.kind === "item" && !sg.interim && sg.item.kind === "block" && sg.item.block.t === "text") return sg.item.block.id;
        }
        return undefined;
    }, [segs]);
    const when = divider(turn.startedAt, prevAt);
    const steps = (seg: string) => router.push({ pathname: "/work", params: { key: sessionKey, turn: turn.id, seg } });
    return (
        <View style={{ paddingHorizontal: 20, paddingTop: when ? 6 : 18, paddingBottom: 4, gap: 14, opacity: turn.archived ? 0.6 : 1 }}>
            {when ? <Rule label={when} /> : null}
            {turn.prompt && !quiet ? (
                <Arrive how={rise}>
                    <Prompt turn={turn} sessionKey={sessionKey} />
                </Arrive>
            ) : null}
            {foldable && hasWork ? (
                <Arrive>
                    <WorkLine label={worked ?? "Worked"} failed={failed} onPress={() => steps("all")} sessionKey={sessionKey} tools={foldedTools} pictured={picturedOf(folded)} />
                </Arrive>
            ) : null}
            {segs.map((seg, i) => (
                <Segment
                    key={seg.kind === "work" ? `w${i}` : itemKey(seg.item)}
                    seg={seg}
                    index={i}
                    folded={foldable}
                    onSteps={steps}
                    sessionKey={sessionKey}
                    turn={turn}
                    live={live}
                    state={state}
                    onCaughtUp={seg.kind === "item" && seg.item.kind === "block" && seg.item.block.id === lastWords ? settled : undefined}
                />
            ))}
            {foldable && !turn.archived && !turn.imported ? <TurnChanges turn={turn} sessionKey={sessionKey} cwd={state.cwd} /> : null}
            {end && !(turn.status === "error" && hasErrorCard(turn.blocks)) ? (
                <Arrive>
                    <EndNote status={turn.status} text={end} />
                </Arrive>
            ) : null}
            {line ? (
                <Arrive key={`${line.kind}:${line.label}`}>
                    <LiveLine label={line.label} detail={line.detail} mono={line.mono} kind={line.kind} />
                </Arrive>
            ) : null}
            {reply && (!wasLive.current || caughtUp) ? (
                <Grow height={36} gap={14}>
                    <Actions text={reply} />
                </Grow>
            ) : null}
        </View>
    );
});

/** Under a reply: copy it. */
function Actions({ text }: { text: string }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", marginTop: -4, marginLeft: -10 }}>
            <Tap
                accessibilityRole="button"
                accessibilityLabel="Copy reply"
                onPress={() => {
                    void Clipboard.setStringAsync(text).then(() => say("Copied"));
                }}
                style={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
            >
                <Copy size={18} color={p.fg3} strokeWidth={1.9} />
            </Tap>
        </View>
    );
}

const DAY = 86_400_000;

/** The time over a turn: the first one, and one after a pause of half an hour or more, or on another day. */
function divider(at: number | undefined, prev: number | undefined): string | undefined {
    if (at === undefined) return undefined;
    const d = new Date(at);
    const sameDay = prev !== undefined && new Date(prev).toDateString() === d.toDateString();
    if (prev !== undefined && sameDay && at - prev < 30 * 60_000) return undefined;
    const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const today = new Date();
    const days = Math.round((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / DAY);
    if (days === 0) return time;
    if (days === 1) return `Yesterday ${time}`;
    if (days < 7) return `${d.toLocaleDateString(undefined, { weekday: "long" })} ${time}`;
    return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) })}, ${time}`;
}

const itemKey = (it: Item) => (it.kind === "activity" ? it.id : it.block.id);

function Segment(props: { seg: Seg<Item>; index: number; folded: boolean; onSteps: (seg: string) => void; sessionKey: string; turn: Turn; live: boolean; state: SessionState; onCaughtUp?: () => void }) {
    const shown = segment(props);
    return shown ? <Arrive>{shown}</Arrive> : null;
}

function segment({ seg, index, folded, onSteps, sessionKey, turn, live, state, onCaughtUp }: { seg: Seg<Item>; index: number; folded: boolean; onSteps: (seg: string) => void; sessionKey: string; turn: Turn; live: boolean; state: SessionState; onCaughtUp?: () => void }): React.ReactNode {
    if (seg.kind === "work") return folded ? null : runLine(seg.items, live, () => onSteps(String(index)), sessionKey);
    if (seg.interim && folded) return null;
    const it = seg.item;
    if (it.kind === "activity") return it.card === "plan" ? <PlanCard t={it.tools[0]!} state={state} sessionKey={sessionKey} /> : !folded ? <ToolRow t={it.tools[0]!} sessionKey={sessionKey} turnId={turn.id} /> : null;
    const b = it.block;
    switch (b.t) {
        case "text":
            return b.text.trim() ? <Words text={(b as TextBlock).text} tone={seg.interim ? "fg2" : undefined} live={live} onCaughtUp={onCaughtUp} sessionKey={sessionKey} id={b.id} /> : null;
        case "notice":
            return <Notice b={b} />;
        case "compact":
            return <Rule label="Context compacted" />;
        case "peer":
            return (
                <View style={{ gap: 4 }}>
                    <T v="meta" tone="fg3" weight="500">
                        From {b.from.title || "another session"}
                    </T>
                    <Markdown text={b.text} size={15} tone="fg2" />
                </View>
            );
        case "shell":
            return (
                <T v="code" mono tone="fg2" numberOfLines={6}>
                    $ {b.command}
                    {"\n"}
                    {b.output}
                </T>
            );
        case "imported":
            return null;
        default:
            void state;
            return null;
    }
}

/**
 * What the agent says. As it streams, it's let out a word at a time (motion.tsx), to the end after the stream stops.
 * The files its images are, it's read from the session's machine.
 */
function Words({ text, tone, live, onCaughtUp, sessionKey, id }: { text: string; tone?: "fg2"; live: boolean; onCaughtUp?: () => void; sessionKey: string; id: string }) {
    const [shown, behind] = useFlowing(text, live);
    useEffect(() => {
        if (!live && !behind) onCaughtUp?.();
    }, [live, behind, onCaughtUp]);
    const src = useMemo(() => ({ sessionKey, reply: id }), [sessionKey, id]);
    return (
        <ImageSource.Provider value={src}>
            <Markdown text={shown} tone={tone} />
        </ImageSource.Provider>
    );
}

/** A run of work in a turn still going: what's done of it, in a line; what's under way is the live line's. */
function runLine(items: Item[], live: boolean, onPress: () => void, sessionKey: string): React.ReactNode {
    const tools = items.flatMap((it) => (it.kind === "activity" ? it.tools : []));
    const done = live ? tools.filter((t) => !isLive(t)) : tools;
    if (!done.length) return null;
    return <WorkLine label={summarize(done)} failed={done.some((t) => t.status === "error" || t.status === "denied")} onPress={onPress} sessionKey={sessionKey} tools={done} pictured={picturedOf(items)} />;
}

function Prompt({ turn, sessionKey }: { turn: Turn; sessionKey: string }) {
    const p = usePalette();
    const pr = turn.prompt!;
    const from = pr.from;
    // Its images over the bubble, when the machine can give them (one just sent says how many).
    const pics = !!pr.images && !!pr.imagesKey && !!turn.pos;
    const extra = [pr.images && !pics ? `${pr.images} image${pr.images > 1 ? "s" : ""}` : "", ...(pr.files ?? []).map((f) => f.name)].filter(Boolean);
    if (pr.scheduled || pr.wake)
        return (
            <View style={{ gap: 4 }}>
                <T v="meta" tone="fg3" weight="500">
                    {pr.scheduled ?? (from ? `From ${from.title}` : "Woken")}
                </T>
                <T v="small" tone="fg2" numberOfLines={4}>
                    {pr.text}
                </T>
            </View>
        );
    // Held, it offers Copy, Fork from here and Rewind to here (control/PromptHold.tsx): its text isn't selectable, as
    // selecting would take the long press.
    const bubble = (
        <PromptHold sessionKey={sessionKey} turnId={turn.id} style={{ alignSelf: "flex-end", maxWidth: "85%", backgroundColor: p.bubble, borderRadius: 20, paddingHorizontal: 15, paddingVertical: 10 }}>
            {pr.steered ? (
                <T v="tiny" tone="plan" weight="600" style={{ marginBottom: 2 }}>
                    Steered
                </T>
            ) : null}
            <T v="body">
                {/* A line break it ends with would be an empty line in the bubble (the desktop shows none). */}
                <Marked text={pr.text.trimEnd()} />
            </T>
            {extra.length ? (
                <T v="meta" tone="fg3" style={{ marginTop: 4 }}>
                    {extra.join(", ")}
                </T>
            ) : null}
        </PromptHold>
    );
    if (!pics) return bubble;
    return (
        <View style={{ gap: 6 }}>
            <PromptPics sessionKey={sessionKey} turn={turn} />
            {pr.text.trim() || extra.length || pr.steered ? bubble : null}
        </View>
    );
}

function Notice({ b }: { b: NoticeBlock }) {
    const p = usePalette();
    const kind = noticeKind(b);
    const now = Date.now();
    if (kind === "switch") return <Rule label={switchLine(b).split("\n")[0]!} />;
    if (kind === "compacted") return <Rule label={COMPACTED_LABEL} />;
    if (kind === "error") {
        const e = errorParts(b, now);
        return (
            <View style={{ backgroundColor: p.dangerBg, borderRadius: 12, padding: 12, gap: 4 }}>
                <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
                    <AlertCircle size={16} color={p.danger} style={{ marginTop: 2 }} />
                    <T v="small" tone="danger" weight="600" style={{ flex: 1 }}>
                        {plainOf(e.title)}
                    </T>
                </View>
                {e.body ? (
                    <T v="code" mono tone="fg2" numberOfLines={8} selectable>
                        {plainOf(e.body)}
                    </T>
                ) : null}
            </View>
        );
    }
    if (kind === "warn") {
        const w = warnParts(b, now);
        return (
            <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start", backgroundColor: p.warnBg, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 9 }}>
                <AlertTriangle size={15} color={p.warn} style={{ marginTop: 2 }} />
                <T v="small" tone="warn" style={{ flex: 1 }}>
                    {plainOf(w.title)}
                    {w.body ? `\n${plainOf(w.body)}` : ""}
                </T>
            </View>
        );
    }
    return (
        <T v="small" tone="fg3">
            {plainOf(b.text)}
        </T>
    );
}

function Rule({ label }: { label: string }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 4 }}>
            <View style={{ flex: 1, height: hairline, backgroundColor: p.line }} />
            <T v="sub" tone="fg3">
                {label}
            </T>
            <View style={{ flex: 1, height: hairline, backgroundColor: p.line }} />
        </View>
    );
}

function EndNote({ status, text }: { status: Turn["status"]; text: string }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            {status === "aborted" ? <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: p.fg3 }} /> : <AlertTriangle size={14} color={status === "error" ? p.danger : p.warn} />}
            <T v="small" tone="fg3">
                {text}
            </T>
        </View>
    );
}

function LiveLine({ label, detail, mono, kind }: { label: string; detail?: string; mono?: boolean; kind: string }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 9, paddingVertical: 4 }}>
            <Spinner size={14} color={kind === "wait" ? p.warn : p.working} />
            <T v="small" tone="fg2" numberOfLines={1} style={{ flex: 1 }}>
                <T v="small" tone={kind === "wait" ? "warn" : "fg"} weight="500">
                    {label}
                </T>
                {detail ? (
                    <T v="small" tone="fg3" mono={mono}>
                        {"  "}
                        {detail}
                    </T>
                ) : null}
            </T>
        </View>
    );
}
