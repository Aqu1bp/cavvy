// A turn's work in the conversation: one line per run of steps ("Read 3 files
// and searched twice", the desktop's own words; "Worked for 2m 5s" once the
// turn is done), which opens the steps in a sheet, a row per call joined by a
// thin line. A row there opens the call's details. A plan stays in the
// conversation as a row of its own. What the calls looked at (a screenshot, an
// image read) is at the end of the line, the first three, each opening the
// viewer; a run that's a single such call opens its image rather than steps.

import { memo } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import type { ThinkingBlock, ToolBlock } from "@shared/protocol";
import { isLive, runningVerb, toolLabel } from "../../../gui/src/lib/tool-words";
import { exitCode } from "../../../gui/src/lib/command-row";
import { duration } from "../../../gui/src/lib/format";
import type { Item } from "./group";
import { Spinner } from "./Spinner";
import { openAgent } from "../work/open";
import { RunPics, viewCallPics } from "../images/Thumbs";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { font, usePalette, type Palette } from "../ui/theme";
import { Bot, ChevronRight, ListTree, CircleX, ClipboardList, FilePen, FilePlus2, FileText, FolderTree, Globe, Hand, Layers, ListChecks, MessageCircleQuestion, Plug, Radar, Search, Smartphone, Sparkles, SquareTerminal, Wrench } from "../ui/icons";

function ToolIcon({ t, color, size = 15 }: { t: ToolBlock; color: string; size?: number }) {
    const n = t.name;
    const I = t.agent
        ? Bot
        : n.startsWith("Browser")
          ? Globe
          : n.startsWith("Simulator")
            ? Smartphone
            : n.startsWith("Theme")
              ? Layers
              : n === "Read"
                ? FileText
                : n === "Grep" || n === "Glob"
                  ? Search
                  : n === "LS"
                    ? FolderTree
                    : n === "Edit" || n === "MultiEdit" || n === "NotebookEdit"
                      ? FilePen
                      : n === "Write"
                        ? FilePlus2
                        : n === "Bash" || n === "BashOutput" || n === "KillShell"
                          ? SquareTerminal
                          : n === "Monitor"
                            ? Radar
                            : n === "WebFetch" || n === "WebSearch"
                              ? Globe
                              : n === "Skill"
                                ? Sparkles
                                : n === "TodoWrite"
                                  ? ListChecks
                                  : n === "AskUserQuestion"
                                    ? MessageCircleQuestion
                                    : n === "ExitPlanMode"
                                      ? ClipboardList
                                      : n.startsWith("mcp__")
                                        ? Plug
                                        : Wrench;
    return <I size={size} color={color} strokeWidth={1.9} />;
}

/**
 * The one call a run's line stands for when what it brought is an image and that's all there is to see (as on the
 * desktop): the line opens the image, not a sheet of one step.
 */
export function picturedOf(items: Item[]): ToolBlock | undefined {
    const it = items.length === 1 ? items[0] : undefined;
    const t = it?.kind === "activity" && it.steps.length === 1 ? it.tools[0] : undefined;
    return t?.imageKeys?.length && !t.diff && t.status === "ok" ? t : undefined;
}

/**
 * A run of work in the conversation, as one line ("Worked for 2m 5s", "Read 3 files"): it opens the steps in a sheet,
 * or with `pictured`, that call's image. What `tools` looked at is at its far right.
 */
export function WorkLine({ label, failed, onPress, sessionKey, tools, pictured }: { label: string; failed?: boolean; onPress: () => void; sessionKey?: string; tools?: readonly ToolBlock[]; pictured?: ToolBlock }) {
    const p = usePalette();
    const shot = pictured && sessionKey ? pictured : undefined;
    const looked = sessionKey && tools?.some((t) => t.imageKeys?.length);
    const line = (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityHint={shot ? `Shows the image${(shot.imageKeys?.length ?? 0) > 1 ? "s" : ""}` : "Shows each step"}
            // Its image gone (or the machine not there to give it), the line opens its one step after all.
            onPress={shot ? () => viewCallPics(sessionKey!, shot, 0, onPress) : onPress}
            style={[{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 36, paddingRight: 10 }, looked ? { flexShrink: 1 } : { alignSelf: "flex-start" }]}
        >
            <ListTree size={19} color={p.fg3} strokeWidth={1.8} />
            <T v="sub" tone="fg3" numberOfLines={1} style={{ flexShrink: 1 }}>
                {label}
            </T>
            {failed ? <CircleX size={15} color={p.danger} /> : null}
            {shot ? null : <ChevronRight size={17} color={p.fg3} strokeWidth={2} />}
        </Tap>
    );
    if (!looked) return line;
    return (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            {line}
            <RunPics sessionKey={sessionKey} tools={tools!} />
        </View>
    );
}

/** The steps in a run of work, for its sheet: tool calls, thinking, and (for a whole turn) what was said on the way. */
export type Step = { kind: "tool"; t: ToolBlock } | { kind: "thinking"; b: ThinkingBlock } | { kind: "said"; id: string; text: string };

export function stepsOf(items: Item[]): Step[] {
    const out: Step[] = [];
    for (const it of items) {
        if (it.kind === "activity") for (const s of it.steps) out.push(s.t === "tool" ? { kind: "tool", t: s } : { kind: "thinking", b: s });
        else if (it.block.t === "thinking") out.push({ kind: "thinking", b: it.block });
        else if (it.block.t === "text" && it.block.text.trim()) out.push({ kind: "said", id: it.block.id, text: it.block.text.trim() });
    }
    return out;
}

/** The steps, one under another, their icons joined by a thin line. */
export function Steps({ steps, sessionKey, turnId }: { steps: Step[]; sessionKey: string; turnId: string }) {
    const p = usePalette();
    return (
        <View>
            {steps.map((s, i) => (
                <View key={s.kind === "tool" ? s.t.id : s.kind === "thinking" ? s.b.id : s.id}>
                    {i ? <View style={{ marginLeft: 31.5, width: 1.5, height: 14, borderRadius: 1, backgroundColor: p.lineStrong }} /> : null}
                    {s.kind === "tool" ? <ToolRow t={s.t} sessionKey={sessionKey} turnId={turnId} big /> : s.kind === "thinking" ? <Thought b={s.b} sessionKey={sessionKey} turnId={turnId} big /> : <Said text={s.text} />}
                </View>
            ))}
        </View>
    );
}

function Said({ text }: { text: string }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", gap: 14, paddingHorizontal: 20, paddingVertical: 6 }}>
            <View style={{ width: 24, alignItems: "center", paddingTop: 8 }}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.fg4 }} />
            </View>
            <T v="sub" tone="fg2" numberOfLines={4} style={{ flex: 1 }}>
                {text.replace(/`([^`\n]+)`/g, "$1").replace(/\*\*([^*\n]+)\*\*/g, "$1")}
            </T>
        </View>
    );
}

const rowStyle = { flexDirection: "row" as const, alignItems: "center" as const, gap: 9, minHeight: 34, paddingVertical: 6, paddingHorizontal: 2, borderRadius: 8 };
/** In the steps sheet: a row as tall as a finger, the icon in a column the joining line runs down. */
const bigRow = { flexDirection: "row" as const, alignItems: "center" as const, gap: 14, minHeight: 48, paddingHorizontal: 20 };
const bigIcon = { width: 24, alignItems: "center" as const };

function argFont(t: ToolBlock) {
    return t.name === "Bash" || t.name === "Read" || t.name === "Edit" || t.name === "Write" || t.name === "MultiEdit" || t.name === "Grep" || t.name === "Glob" || t.name === "LS";
}

function statusMark(t: ToolBlock, p: Palette) {
    if (isLive(t)) return <Spinner size={13} color={t.status === "awaiting" ? p.warn : p.working} />;
    if (t.status === "error" || t.status === "denied") return <CircleX size={14} color={p.danger} />;
    if (t.name === "Bash") {
        const code = exitCode(t);
        if (code !== undefined && code !== 0)
            return (
                <T v="tiny" tone="danger" mono>
                    {code}
                </T>
            );
    }
    return null;
}

export const ToolRow = memo(function ToolRow({ t, sessionKey, turnId, big }: { t: ToolBlock; sessionKey: string; turnId: string; big?: boolean }) {
    const p = usePalette();
    const live = isLive(t);
    const { verb, arg } = toolLabel(t);
    const shown = live ? runningVerb(t) : verb;
    const diff = t.diff;
    const short = arg && argFont(t) && t.name !== "Bash" ? arg.replace(/^.*\/(?=[^/]+\/[^/]+$)/, "…/") : arg;
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={`${shown} ${arg ?? ""}`}
            // A sub-agent's call opens its own view, as on the desktop; another call, its details.
            onPress={() => (t.agent ? openAgent(sessionKey, t.id, !!big) : router.push({ pathname: "/tool", params: { key: sessionKey, turn: turnId, block: t.id } }))}
            style={big ? bigRow : rowStyle}
            feedback={big ? "fill" : "dim"}
        >
            <View style={big ? bigIcon : undefined}>
                <ToolIcon t={t} color={live ? p.fg2 : big ? p.fg2 : p.fg3} size={big ? 20 : 15} />
            </View>
            <T v={big ? "row" : "small"} tone={live || big ? "fg" : "fg2"} numberOfLines={1} style={{ flex: 1 }}>
                <T v={big ? "row" : "small"} tone={live || big ? "fg" : "fg2"} weight={big ? "400" : "500"}>
                    {shown}
                </T>
                {short ? (
                    <T v="small" tone="fg3" style={argFont(t) ? { fontFamily: font.mono, fontSize: 12.5 } : undefined}>
                        {"  "}
                        {short}
                    </T>
                ) : null}
            </T>
            {diff && (diff.added || diff.removed) ? (
                <T v="tiny" mono>
                    <T v="tiny" mono tone="ok">
                        +{diff.added}
                    </T>{" "}
                    <T v="tiny" mono tone="danger">
                        −{diff.removed}
                    </T>
                </T>
            ) : null}
            {t.imageKeys?.length && !t.diff && !live ? <RunPics sessionKey={sessionKey} tools={[t]} /> : null}
            {t.status === "awaiting" ? <Hand size={14} color={p.warn} /> : statusMark(t, p)}
            {big ? <ChevronRight size={18} color={p.fg3} /> : null}
        </Tap>
    );
});

function Thought({ b, sessionKey, turnId, big }: { b: ThinkingBlock; sessionKey: string; turnId: string; big?: boolean }) {
    const p = usePalette();
    const live = b.durationMs === undefined;
    return (
        <Tap accessibilityRole="button" feedback={big ? "fill" : "dim"} onPress={() => router.push({ pathname: "/tool", params: { key: sessionKey, turn: turnId, block: b.id } })} style={big ? bigRow : rowStyle}>
            <View style={big ? bigIcon : undefined}>
                <Sparkles size={big ? 20 : 15} color={big ? p.fg2 : p.fg3} strokeWidth={1.9} />
            </View>
            <T v={big ? "row" : "small"} tone={big ? "fg" : "fg3"} style={{ flex: 1 }} numberOfLines={1}>
                {live ? "Thinking" : b.durationMs! >= 1000 ? `Thought for ${duration(b.durationMs!)}` : "Thought briefly"}
            </T>
            {live ? <Spinner size={13} color={p.fg3} /> : null}
            {big ? <ChevronRight size={18} color={p.fg3} /> : null}
        </Tap>
    );
}
