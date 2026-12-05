// A call's details, from its row: the command and what it printed, an edit's
// changes, what it was given, the images it brought. Asked of the machine whole
// (the list holds calls folded, without their output); output cut short shows
// whole on request, as on the desktop ("Show full output").

import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { Loading } from "../ui/Loading";
import { useLocalSearchParams } from "expo-router";
import type { Block, ToolBlock } from "@shared/protocol";
import { toolLabel } from "../../../gui/src/lib/tool-words";
import { stripAnsi } from "../../../gui/src/lib/format";
import { openSession, say, type OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { AGENT_TURN, turnOf } from "../work/state";
import { ToolPics } from "../images/Thumbs";
import { Tap } from "../ui/Tap";
import { Well } from "../ui/Glass";
import { T } from "../ui/Text";
import { font, mono, usePalette } from "../ui/theme";
import { Markdown } from "../transcript/Markdown";
import { Diff } from "../ui/Diff";
import { markShown } from "../ui/perf";
import { SheetScroll } from "../ui/Sheet";

export default function Tool() {
    const { key: raw, turn, block } = useLocalSearchParams<{ key: string; turn: string; block: string }>();
    const key = decodeURIComponent(raw ?? "");
    const p = usePalette();
    const s = openSession(key);
    const shown = useStore(s!.store, (x) => {
        const t = x.view ? turnOf(x.view, turn ?? "") : undefined;
        return t?.blocks.find((b) => b.id === block) ?? t?.blocks.flatMap((b) => (b.t === "tool" && b.sub ? b.sub.tools : [])).find((b) => b.id === block);
    });
    const [whole, setWhole] = useState<Block | undefined>();
    // A sub-agent's call: what the phone has of it is all the machine would send.
    const ofAgent = (turn ?? "").startsWith(AGENT_TURN);
    useEffect(() => {
        if (!s || !turn || !block || ofAgent) return;
        s.machine
            .call("session.block", { id: s.id, turnId: turn, blockId: block })
            .then((b) => b && setWhole(b))
            .catch(() => undefined);
    }, [s, turn, block, (shown as ToolBlock | undefined)?.status]);
    const b = whole ?? shown;
    useEffect(() => markShown("details"), []);
    const title = b?.t === "tool" ? toolLabel(b).verb : b?.t === "thinking" ? "Thinking" : "";
    return (
        <SheetScroll title={title}>
            {!b ? (
                <Loading color={p.fg3} style={{ padding: 40 }} />
            ) : (
                <View style={{ paddingHorizontal: 12, paddingTop: 2, gap: 12 }}>{b.t === "tool" ? <ToolDetail t={b} s={s!} sessionKey={key} ofAgent={ofAgent} /> : b.t === "thinking" ? <Markdown text={b.text || "…"} size={15} tone="fg2" /> : null}</View>
            )}
        </SheetScroll>
    );
}

function ToolDetail({ t, s, sessionKey, ofAgent }: { t: ToolBlock; s: OpenSession; sessionKey: string; ofAgent: boolean }) {
    const p = usePalette();
    const { arg } = toolLabel(t);
    const command = t.name === "Bash" ? String(t.input?.command ?? "") : undefined;
    const [full, setFull] = useState<string>();
    const [loading, setLoading] = useState(false);
    const output = stripAnsi(full ?? t.output ?? t.progress ?? "").replace(/\n+$/, "");
    const running = t.status === "running" || t.status === "streaming" || t.status === "queued" || t.status === "awaiting";
    // Only the main conversation's results can be asked for whole: a sub-agent's aren't in it.
    const more = t.outputTruncated && full === undefined && !running && !ofAgent;
    const loadFull = async () => {
        setLoading(true);
        try {
            setFull((await s.machine.call("session.toolOutput", { id: s.id, toolId: t.id })).output);
        } catch (e) {
            say((e as Error).message || "Couldn't load the output", "error");
        } finally {
            setLoading(false);
        }
    };
    // What it was asked, when there's no command or diff to show it: a file's content as the code it is; anything
    // else as its input, less the path already under the title.
    const content = !command && !t.diff && typeof t.input?.content === "string" ? (t.input.content as string).replace(/\n+$/, "") : undefined;
    const rest = t.input ? Object.fromEntries(Object.entries(t.input).filter(([k]) => k !== "file_path" && k !== "path" && k !== "content")) : {};
    const input = !command && !t.diff && content === undefined && Object.keys(rest).length ? JSON.stringify(rest, null, 2) : undefined;
    return (
        <>
            {arg && !command && !t.diff ? (
                <T mono tone="fg3" selectable style={{ fontSize: 13, lineHeight: 18, paddingHorizontal: 8 }}>
                    {arg}
                </T>
            ) : null}
            {command ? <Code text={command} prompt /> : null}
            {t.diff ? <Diff d={t.diff} /> : null}
            {content !== undefined ? <Code text={content.length > 20000 ? `${content.slice(0, 20000)}…` : content} /> : null}
            {input ? <Code text={input} /> : null}
            {t.imageKeys?.length ? <ToolPics sessionKey={sessionKey} t={t} /> : null}
            {output ? (
                <View style={{ gap: 4 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", minHeight: 32, paddingHorizontal: 8 }}>
                        <T v="label" tone={t.status === "error" ? "danger" : "fg3"} style={{ flex: 1 }}>
                            {t.status === "error" ? "Error" : "Output"}
                        </T>
                        {more ? (
                            <Tap accessibilityRole="button" disabled={loading} onPress={() => void loadFull()} hitSlop={12} style={{ minHeight: 32, justifyContent: "center" }}>
                                <T weight="600" style={{ fontSize: 13.5, lineHeight: 18, color: p.accentText }}>
                                    {loading ? "Loading…" : "Show full output"}
                                </T>
                            </Tap>
                        ) : null}
                    </View>
                    <Code text={full === undefined && output.length > 20000 ? `…${output.slice(-20000)}` : output} tone={t.status === "error" ? "danger" : undefined} wrap={t.status === "error"} />
                </View>
            ) : null}
        </>
    );
}

/** Code keeps its lines and scrolls sideways; `wrap`: a message, read in full where it is. */
function Code({ text, prompt, tone, wrap }: { text: string; prompt?: boolean; tone?: "danger"; wrap?: boolean }) {
    const p = usePalette();
    const style = { fontFamily: font.mono, fontSize: 12, lineHeight: 19, color: tone === "danger" ? p.danger : prompt ? p.fg : p.fg2 };
    // A whole output can run to thousands of lines: drawn in pieces, as one text that tall doesn't draw.
    const pieces = text.length > 20000 ? chunks(text, 300) : undefined;
    const body = pieces ? (
        <View>
            {pieces.map((c, i) => (
                <T key={i} selectable style={style}>
                    {c}
                </T>
            ))}
        </View>
    ) : (
        <T selectable style={style}>
            {prompt ? <T style={{ fontFamily: font.mono, fontSize: 12, lineHeight: 19, color: p.fg3 }}>$ </T> : null}
            {prompt ? <T style={{ fontFamily: mono("600").fontFamily, fontSize: 12, lineHeight: 19, color: p.fg }}>{text}</T> : text}
        </T>
    );
    return (
        <Well>
            {wrap ? (
                <View style={{ paddingHorizontal: 13, paddingVertical: 12 }}>{body}</View>
            ) : (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 13, paddingVertical: 12 }}>
                    {body}
                </ScrollView>
            )}
        </Well>
    );
}

/** The text in runs of `lines` lines. */
function chunks(text: string, lines: number): string[] {
    const all = text.split("\n");
    const out: string[] = [];
    for (let i = 0; i < all.length; i += lines) out.push(all.slice(i, i + lines).join("\n"));
    return out;
}
