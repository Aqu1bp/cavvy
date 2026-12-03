// A reply's Markdown, drawn as native text: marked's lexer (the parser the
// desktop uses) gives the tokens, and each becomes a Text or a View. A reply
// that's still streaming is lexed again as it grows; a finished one once.
// Code is a well with its language and Copy over it, coloured as the desktop
// colours it once its fence has closed (highlight.ts); a diff's lines are
// tinted. A table is a card whose columns line up, as wide as the reply when
// it fits and scrolling sideways inside when it doesn't. An image stands in
// its place, between the runs of text around it: a file the reply links to is
// shown (images/ReplyImage.tsx), anything else is its name.

import { memo, useContext, useEffect, useMemo, useState } from "react";
import { Linking, ScrollView, Text, useWindowDimensions, View, type TextStyle } from "react-native";
import * as Clipboard from "expo-clipboard";
import { marked, type Token, type Tokens } from "marked";
import { codeLabel } from "../../../gui/src/lib/code-label";
import { hrefPath, parsePathRef, safeHref } from "../../../gui/src/lib/markdown";
import { ImageLine, ImageSource, ReplyImage } from "../images/ReplyImage";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { Check, Copy } from "../ui/icons";
import { font, hairline, monoFace, radius, usePalette, type Palette } from "../ui/theme";
import { say } from "../state/app";
import { FindQuery, findBg, markText } from "../find/marks";
import { foldCase } from "@shared/protocol";
import { grammarFor, light, litBefore, type Kind, type Lit } from "./highlight";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };
const decode = (s: string) => (s.includes("&") ? s.replace(/&(#?\w+);/g, (m, e: string) => ENTITIES[e] ?? (e.startsWith("#x") ? String.fromCodePoint(parseInt(e.slice(2), 16)) : e.startsWith("#") ? String.fromCodePoint(Number(e.slice(1))) : m)) : s);

interface Ctx {
    p: Palette;
    base: TextStyle;
    /** What Find marks, case-folded ("" for nothing), in its colour. */
    q?: string;
    qBg?: string;
    /** The reply's session, to read the files its images are; none, and they're their names. */
    src?: { sessionKey: string; reply: string };
    /** The files its images are, in order, as they're drawn: the viewer steps through them. */
    shots: string[];
}

/** Text as drawn, with what Find looks for marked in it. */
const mk = (text: string, c: Ctx, key: string) => (c.q ? markText(text, c.q, c.qBg!, key) : text);

function inline(tokens: Token[] | undefined, c: Ctx, key = "i"): React.ReactNode[] {
    if (!tokens) return [];
    return tokens.map((t, i) => {
        const k = `${key}.${i}`;
        switch (t.type) {
            case "strong":
                return (
                    <T key={k} style={[c.base, { fontWeight: "600" as TextStyle["fontWeight"] }]}>
                        {inline((t as Tokens.Strong).tokens, c, k)}
                    </T>
                );
            case "em":
                return (
                    <T key={k} style={[c.base, { fontStyle: "italic" }]}>
                        {inline((t as Tokens.Em).tokens, c, k)}
                    </T>
                );
            case "del":
                return (
                    <T key={k} style={[c.base, { textDecorationLine: "line-through" }]}>
                        {inline((t as Tokens.Del).tokens, c, k)}
                    </T>
                );
            case "codespan":
                return (
                    <T key={k} style={{ fontFamily: font.mono, fontSize: Math.round((c.base.fontSize ?? 16) * 0.86 * 2) / 2, color: c.p.fg, backgroundColor: c.p.sheet2 }}>
                        {/* No-break spaces: the padding stays with the code, so a line that breaks before it leaves no shaded space behind. */}
                        {mk(` ${decode((t as Tokens.Codespan).text)} `, c, k)}
                    </T>
                );
            case "link": {
                const l = t as Tokens.Link;
                // A link to a file on the machine (an agent naming what it changed) has nowhere to open here: it reads as text.
                if (!/^https?:\/\//.test(l.href)) return inline(l.tokens, c, k);
                return (
                    <T key={k} style={[c.base, { color: c.p.accentText, textDecorationLine: "underline", textDecorationColor: `${c.p.accentText}59` }]} accessibilityRole="link" onPress={() => void Linking.openURL(l.href)}>
                        {inline(l.tokens, c, k)}
                    </T>
                );
            }
            case "br":
                return "\n";
            case "image":
                // In a link, a heading or a table, or among emphasis: its name, set apart as the desktop sets it.
                return (
                    <T key={k} style={{ fontSize: Math.round(((c.base.fontSize ?? 16) - 2.5) * 2) / 2, color: c.p.fg2, backgroundColor: c.p.sheet2 }}>
                        {mk(`\u00a0${imageLabel(t as Tokens.Image)}\u00a0`, c, k)}
                    </T>
                );
            case "checkbox":
                // A task's box is drawn by its list (Task).
                return null;
            case "text":
            case "escape": {
                const x = t as Tokens.Text;
                return x.tokens ? <T key={k} style={c.base}>{inline(x.tokens, c, k)}</T> : mk(decode(x.text), c, k);
            }
            case "html":
                return mk(decode((t as Tokens.HTML).text), c, k);
            default:
                return mk(decode((t as Tokens.Generic).raw ?? ""), c, k);
        }
    });
}

// ---- Images -------------------------------------------------------------

/**
 * Where an image is on the session's machine, by the desktop's rule (lib/markdown.ts hrefPath): a path, relative
 * to the session's folder or not, or a file: URL; undefined for anything else.
 */
function imagePath(href: string): string | undefined {
    const h = href.trim();
    if (!/^file:/i.test(h)) return hrefPath(h)?.path;
    // React Native's URL doesn't read a file: URL's path: read here as the desktop's does (no host, or localhost).
    const m = /^file:(?:\/\/(?:localhost)?(?=\/))?(\/(?!\/)[^?#]*)/i.exec(h);
    try {
        return m ? parsePathRef(decodeURIComponent(m[1]!), "target")?.path : undefined;
    } catch {
        return undefined;
    }
}

/** The last part of a path or a URL's, as it reads. */
function lastPart(s: string): string {
    const name = s.replace(/[?#].*$/, "").replace(/\/+$/, "");
    const last = name.slice(name.lastIndexOf("/") + 1);
    try {
        return decodeURIComponent(last);
    } catch {
        return last;
    }
}

/** What an image goes by when it isn't shown: its alt text, else its file's name. */
function imageLabel(im: Tokens.Image): string {
    const url = safeHref(im.href);
    const path = url ? undefined : imagePath(im.href);
    return decode(im.text.trim()) || (url && /^https?:/i.test(url) ? lastPart(url.replace(/^https?:\/\/[^/]*/i, "")) : path ? lastPart(path) : "") || "image";
}

/** An image where it stands: a file the reply links to, shown; an image on the web, a line that opens it; else its name. */
function picture(im: Tokens.Image, c: Ctx, key: string): React.ReactNode {
    const label = imageLabel(im);
    const url = safeHref(im.href);
    if (url) return <ImageLine key={key} label={label} url={url} />;
    const path = c.src ? imagePath(im.href) : undefined;
    if (!path) return <ImageLine key={key} label={label} />;
    c.shots.push(path);
    return <ReplyImage key={`${key}:${path}`} src={c.src!} path={path} label={label} shots={c.shots} n={c.shots.length - 1} />;
}

/** A line break, or nothing but spaces: what's left at a run's edge when an image is taken out from beside it. */
const blank = (t: Token) => t.type === "br" || (t.type === "text" && !(t as Tokens.Text).tokens && !(t as Tokens.Text).text.trim());

/** A run of text between images, without the line breaks and spaces at its edges. */
function trimRun(run: Token[]): Token[] {
    let a = 0;
    let b = run.length;
    while (a < b && blank(run[a]!)) a++;
    while (b > a && blank(run[b - 1]!)) b--;
    const out = run.slice(a, b);
    const edge = (i: number, f: (s: string) => string) => {
        const t = out[i];
        if (t?.type === "text" && !(t as Tokens.Text).tokens) out[i] = { ...(t as Tokens.Text), text: f((t as Tokens.Text).text) };
    };
    edge(0, (s) => s.trimStart());
    edge(out.length - 1, (s) => s.trimEnd());
    return out;
}

/** A paragraph with images in it: its text in runs, and each image between them in its place, as wide as the reply. */
function withImages(tokens: Token[], c: Ctx, key: string): React.ReactNode[] {
    const out: React.ReactNode[] = [];
    let run: Token[] = [];
    let from = 0;
    const flush = (next: number) => {
        const shown = trimRun(run);
        if (shown.length)
            out.push(
                <T key={`${key}.t${from}`} selectable style={c.base}>
                    {inline(shown, c, `${key}.t${from}`)}
                </T>,
            );
        run = [];
        from = next;
    };
    tokens.forEach((t, i) => {
        if (t.type !== "image") return void run.push(t);
        flush(i + 1);
        out.push(picture(t as Tokens.Image, c, `${key}.m${i}`));
    });
    flush(tokens.length);
    return out;
}

const hasImage = (tokens: Token[] | undefined) => !!tokens?.some((t) => t.type === "image");

// ---- Code ---------------------------------------------------------------

const CODE = { fontFamily: font.mono, fontSize: 13, lineHeight: 21 } as const;
const CODE_PAD = 14;

const tone = (p: Palette, kind: Kind | undefined): string | undefined =>
    kind === "keyword"
        ? p.syn.keyword
        : kind === "string"
          ? p.syn.string
          : kind === "comment"
            ? p.syn.comment
            : kind === "function"
              ? p.syn.fn
              : kind === "constant"
                ? p.syn.number
                : kind === "link"
                  ? p.syn.type
                : kind === "parameter" || kind === "punctuation"
                  ? p.fg2
                  : undefined;

/** A unified diff's line: what it is, for its tint. */
const diffLine = (line: string): "add" | "del" | "hunk" | "head" | undefined =>
    /^(\+\+\+|---|diff |index )/.test(line) ? "head" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith("@@") ? "hunk" : undefined;

function Code({ text, lang, closed, c }: { text: string; lang?: string; closed: boolean; c: Ctx }) {
    const p = c.p;
    const code = text.replace(/\n$/, "");
    const isDiff = /^(diff|patch)$/i.test(lang ?? "");
    // Coloured once it's whole: a block still being written changes with every word.
    const grammar = closed && !isDiff ? grammarFor(lang) : undefined;
    const [lit, setLit] = useState<Lit | null | undefined>(() => (grammar ? litBefore(code, grammar) : undefined));
    useEffect(() => {
        if (!grammar) return setLit(undefined);
        const before = litBefore(code, grammar);
        if (before !== undefined) return setLit(before);
        let live = true;
        // After the frame that shows it plain: colouring is the JS thread's work, and the code reads fine meanwhile.
        const t = setTimeout(() => void light(code, grammar).then((l) => live && setLit(l)), 0);
        return () => {
            live = false;
            clearTimeout(t);
        };
    }, [code, grammar]);
    const label = codeLabel(lang);

    let body: React.ReactNode;
    if (isDiff) {
        body = code.split("\n").map((line, i) => {
            const kind = diffLine(line);
            return (
                <View key={i} style={{ paddingHorizontal: CODE_PAD, backgroundColor: kind === "add" ? p.addBg : kind === "del" ? p.delBg : undefined }}>
                    <Text style={[CODE, { color: kind === "add" ? p.addFg : kind === "del" ? p.delFg : kind ? p.fg3 : p.fg2 }]}>{mk(line || " ", c, `d${i}`)}</Text>
                </View>
            );
        });
    } else {
        // What Find looks for may run across coloured pieces: while it's found here, the block is plain, so it's marked whole.
        const found = !!c.q && foldCase(code).includes(c.q);
        const lines: Lit = (!found && lit) || code.split("\n").map((line) => [{ text: line }]);
        body = (
            <Text selectable style={[CODE, { color: p.fg, paddingHorizontal: CODE_PAD }]}>
                {lines.map((line, i) => [
                    ...line.map((piece, j) => {
                        const color = tone(p, piece.kind);
                        const key = `${i}.${j}`;
                        return color || piece.italic || piece.bold ? (
                            <Text key={key} style={{ color, fontFamily: monoFace(piece.bold ? "600" : "400", piece.italic) }}>
                                {mk(piece.text, c, key)}
                            </Text>
                        ) : (
                            mk(piece.text, c, key)
                        );
                    }),
                    i < lines.length - 1 ? "\n" : null,
                ])}
            </Text>
        );
    }

    return (
        <View style={{ borderRadius: radius.well, backgroundColor: p.well, borderWidth: hairline, borderColor: p.wellStroke, overflow: "hidden" }}>
            <View style={{ flexDirection: "row", alignItems: "center", height: 36, paddingLeft: CODE_PAD, paddingRight: 4, borderBottomWidth: hairline, borderBottomColor: p.wellStroke }}>
                <T style={{ flex: 1, fontSize: 12.5, lineHeight: 16, fontWeight: "500", color: p.fg3 }} numberOfLines={1}>
                    {label}
                </T>
                <Tap
                    accessibilityRole="button"
                    accessibilityLabel={label ? `Copy ${label} code` : "Copy code"}
                    hitSlop={{ top: 5, bottom: 5 }}
                    onPress={() => void Clipboard.setStringAsync(code).then(() => say("Copied"))}
                    style={{ height: 36, paddingHorizontal: 10, flexDirection: "row", alignItems: "center", gap: 5, borderRadius: 9 }}
                >
                    <Copy size={14} color={p.fg2} strokeWidth={2} />
                    <T style={{ fontSize: 13, lineHeight: 17, fontWeight: "500", color: p.fg2 }}>Copy</T>
                </Tap>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexGrow: 1, paddingTop: 12, paddingBottom: 12 }}>
                <View style={{ flexGrow: 1 }}>{body}</View>
            </ScrollView>
        </View>
    );
}

// ---- Tables -------------------------------------------------------------

const CELL = { fontSize: 14.5, lineHeight: 20 };
const HEAD = { fontSize: 13, lineHeight: 18 };
const CELL_PAD = 12;
/** A column's width before it wraps, and the least it gets. */
const WIDEST = 260;
const NARROWEST = 52;
/** The widest a column gets for a word that can't break. */
const UNBROKEN = 320;
/** Prose wraps to this before it wraps further: narrower, it reads a word or two a line. */
const PROSE = 110;

/** A character's width in ems: the system font (code in its mono, a size smaller), roughly. */
const em = (ch: string, code: boolean) =>
    code ? 0.6 * 0.83 : /[il.,:;'|!·\s]/.test(ch) ? 0.28 : /[mwMW@%]/.test(ch) ? 0.86 : /[A-Z0-9]/.test(ch) ? 0.62 : ch.codePointAt(0)! > 0x2e80 ? 1 : 0.56;

/**
 * Roughly how wide `s` is on one line at `size`, and its widest word (what the column can't be narrower than without
 * breaking a word): no text measuring on a phone. Code in backticks is mono and is one word, as a path doesn't break.
 */
function guessWidth(s: string, size: number, bold: boolean): { line: number; word: number } {
    let line = 0;
    let word = 0;
    let run = 0;
    let code = false;
    for (const ch of s) {
        if (ch === "`") {
            code = !code;
            run += 0.5;
            line += 0.5;
            continue;
        }
        const w = em(ch, code);
        line += w;
        if (/\s/.test(ch) && !code) {
            word = Math.max(word, run);
            run = 0;
        } else run += w;
    }
    const k = size * (bold ? 1.06 : 1);
    return { line: line * k, word: Math.max(word, run) * k };
}

/**
 * Columns' widths in `room`. As wide as they'd like when that fits, filled out to the room. Otherwise the prose wraps
 * to fit: down to a comfortable width (`soft`) first, then, if that's still too wide, as far as its longest word
 * (`hard`): a column you'd scroll to read on every row is worse than a few more lines. Only a table that can't fit
 * even then scrolls, its prose no wider than half the reply, so a swipe shows the next columns.
 */
function fit(natural: number[], soft: number[], hard: number[], room: number): number[] {
    const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);
    // From `from` towards `to`, each column giving up its share of what it has over `to`, to come to `room` in all.
    const toward = (from: number[], to: number[]) => {
        const over = sum(from) - sum(to);
        return from.map((w, j) => Math.floor(to[j]! + (over ? ((w - to[j]!) * (room - sum(to))) / over : 0)));
    };
    const total = sum(natural);
    if (total <= room) return natural.map((w) => Math.floor((w / total) * room));
    if (sum(soft) <= room) return toward(natural, soft);
    if (sum(hard) <= room) return toward(soft, hard);
    return natural.map((w, j) => Math.min(w, Math.max(hard[j]!, Math.round(room / 2))));
}

/** What a cell reads as, without its Markdown. */
const cellText = (s: string) => s.replace(/\*\*|__|~~/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");

/** A column of numbers (amounts, counts, sizes, changes like +12 −4): set to the right, figures lined up. */
const NUMBER = /^[-+−~≈]?\s*[$€£¥]?\s*[\d.,]+\s*(%|[kKmMbBxX]|ms|s|KB|MB|GB|B)?(\s+[-+−][\d.,]+)?$/;
const numbersOnly = (cells: string[]) => {
    const filled = cells.map((x) => x.trim()).filter((x) => x && !/^[—–-]$/.test(x));
    return filled.length > 0 && filled.every((x) => NUMBER.test(cellText(x).replace(/`/g, "")));
};

function Table({ tb, c, k }: { tb: Tokens.Table; c: Ctx; k: string }) {
    const p = c.p;
    // Until it's laid out, the reply's width on this screen.
    const [room, setRoom] = useState(useWindowDimensions().width - 40);
    const cols = tb.header.length;
    const align = Array.from({ length: cols }, (_, j) => (tb.align[j] === "right" || (tb.align[j] !== "center" && numbersOnly(tb.rows.map((r) => r[j]?.text ?? ""))) ? "right" : tb.align[j] === "center" ? "center" : "left"));
    // Padding, and a little over the guess: a cell a hair too narrow wraps its last word.
    const pad = CELL_PAD * 2 + 6;
    const sizes = Array.from({ length: cols }, (_, j) => {
        let line = 0;
        let word = 0;
        for (const [x, head] of [[tb.header[j], true], ...tb.rows.map((r) => [r[j], false] as const)] as const) {
            const g = guessWidth(cellText(x?.text ?? ""), head ? HEAD.fontSize : CELL.fontSize, head);
            line = Math.max(line, g.line);
            word = Math.max(word, g.word);
        }
        // Wider than WIDEST only for what can't break (a path, say), to a point.
        const natural = Math.min(Math.max(WIDEST, Math.min(UNBROKEN, Math.ceil(word) + pad)), Math.max(NARROWEST, Math.ceil(line) + pad));
        const hard = Math.min(natural, Math.max(NARROWEST, Math.ceil(word) + pad));
        return { natural, hard, soft: Math.max(hard, Math.min(PROSE, natural)) };
    });
    const widths = fit(
        sizes.map((x) => x.natural),
        sizes.map((x) => x.soft),
        sizes.map((x) => x.hard),
        room,
    );
    const total = widths.reduce((a, b) => a + b, 0);
    const cell = (x: Tokens.TableCell | undefined, j: number, head: boolean) => (
        <View key={j} style={{ width: widths[j], paddingHorizontal: CELL_PAD, paddingVertical: head ? 8 : 9 }}>
            <T style={[c.base, head ? { ...HEAD, fontWeight: "600", color: p.fg2 } : CELL, { textAlign: align[j] as TextStyle["textAlign"] }, align[j] === "right" && !head ? { fontVariant: ["tabular-nums"] } : null]}>
                {inline(x?.tokens, { ...c, base: { ...c.base, ...(head ? HEAD : CELL) } }, `${k}.${j}`)}
            </T>
        </View>
    );
    return (
        <View
            onLayout={(e) => {
                const w = Math.floor(e.nativeEvent.layout.width - 2 * hairline);
                if (Math.abs(w - room) > 1) setRoom(w);
            }}
            style={{ borderRadius: radius.well, borderWidth: hairline, borderColor: p.line, overflow: "hidden" }}
        >
            <ScrollView horizontal showsHorizontalScrollIndicator={false} scrollEnabled={total > room + 1}>
                <View>
                    <View style={{ flexDirection: "row", backgroundColor: p.well }}>{tb.header.map((x, j) => cell(x, j, true))}</View>
                    {tb.rows.map((r, ri) => (
                        <View key={ri} style={{ flexDirection: "row", borderTopWidth: hairline, borderTopColor: p.line }}>
                            {Array.from({ length: cols }, (_, j) => cell(r[j], j, false))}
                        </View>
                    ))}
                </View>
            </ScrollView>
        </View>
    );
}

// ---- Blocks -------------------------------------------------------------

/** A task's box: ticked, filled in the colour of done. */
function TaskBox({ checked, c }: { checked: boolean; c: Ctx }) {
    const size = 17;
    const lh = c.base.lineHeight ?? 24;
    return (
        <View style={{ height: lh, justifyContent: "center" }}>
            <View
                style={{
                    width: size,
                    height: size,
                    borderRadius: 5,
                    borderWidth: checked ? 0 : 1.5,
                    borderColor: c.p.fg4,
                    backgroundColor: checked ? c.p.ok : undefined,
                    alignItems: "center",
                    justifyContent: "center",
                }}
            >
                {checked ? <Check size={12} color={c.p.base} strokeWidth={3} /> : null}
            </View>
        </View>
    );
}

/** A fence that's been closed (its closing backticks or tildes are there): the block is whole. */
const closedFence = (raw: string) => /\n\s{0,3}(`{3,}|~{3,})\s*\n?$/.test(raw);

function blocks(tokens: Token[], c: Ctx, key = "b", depth = 0): React.ReactNode[] {
    const out: React.ReactNode[] = [];
    tokens.forEach((t, i) => {
        const k = `${key}.${i}`;
        switch (t.type) {
            case "space":
            case "checkbox":
                return;
            case "paragraph": {
                const inl = (t as Tokens.Paragraph).tokens;
                if (hasImage(inl)) return void out.push(...withImages(inl, c, k));
                out.push(
                    <T key={k} selectable style={c.base}>
                        {inline(inl, c, k)}
                    </T>,
                );
                return;
            }
            case "heading": {
                const h = t as Tokens.Heading;
                // Never smaller than what it heads: the levels step down to the reading size, the last one quieter.
                const body = c.base.fontSize ?? 16;
                const size = h.depth <= 2 ? body + 4 : body + 0.5;
                out.push(
                    <T
                        key={k}
                        selectable
                        style={[c.base, { fontSize: size, lineHeight: Math.round(size * (h.depth <= 2 ? 1.28 : 1.35)), fontWeight: "600", letterSpacing: h.depth <= 2 ? -0.36 : -0.13, color: h.depth >= 4 ? c.p.fg2 : c.base.color, marginTop: i ? (h.depth <= 2 ? 12 : 10) : 0, marginBottom: -4 }]}
                    >
                        {inline(h.tokens, c, k)}
                    </T>,
                );
                return;
            }
            case "code": {
                const x = t as Tokens.Code;
                out.push(<Code key={k} text={x.text} lang={x.lang?.split(/\s/)[0]} closed={x.codeBlockStyle === "indented" || closedFence(x.raw)} c={c} />);
                return;
            }
            case "blockquote":
                out.push(
                    <View key={k} style={{ borderLeftWidth: 2.5, borderLeftColor: c.p.lineStrong, paddingLeft: 14, paddingVertical: 2, gap: 8 }}>
                        {blocks((t as Tokens.Blockquote).tokens, { ...c, base: { ...c.base, color: c.p.fg2 } }, k, depth)}
                    </View>,
                );
                return;
            case "hr":
                out.push(<View key={k} style={{ height: hairline, backgroundColor: c.p.line, marginVertical: 8 }} />);
                return;
            case "list": {
                const l = t as Tokens.List;
                const start = typeof l.start === "number" ? l.start : 1;
                // A nested list is the detail: a step quieter, with dashes (as the desktop draws it).
                const nested = depth > 0;
                const inner = nested ? { ...c, base: { ...c.base, color: c.p.fg2 } } : c;
                const marker = (j: number) => (l.ordered ? `${start + j}.` : nested ? "–" : "•");
                out.push(
                    <View key={k} style={{ gap: l.loose ? 10 : 6 }}>
                        {l.items.map((item, j) => (
                            <View key={j} style={{ flexDirection: "row", gap: item.task ? 10 : 8 }}>
                                {item.task ? (
                                    <TaskBox checked={!!item.checked} c={c} />
                                ) : (
                                    <T style={[c.base, { minWidth: l.ordered ? 22 : 14, color: c.p.fg3, textAlign: l.ordered ? "right" : "center", fontVariant: ["tabular-nums"] }]}>{marker(j)}</T>
                                )}
                                <View style={{ flex: 1, gap: 6 }}>{blocks(item.tokens, inner, `${k}.${j}`, depth + 1)}</View>
                            </View>
                        ))}
                    </View>,
                );
                return;
            }
            case "table":
                out.push(<Table key={k} tb={t as Tokens.Table} c={c} k={k} />);
                return;
            case "text": {
                // A tight list item's text: inline, no paragraph around it.
                const x = t as Tokens.Text;
                if (hasImage(x.tokens)) return void out.push(...withImages(x.tokens!, c, k));
                out.push(
                    <T key={k} selectable style={c.base}>
                        {x.tokens ? inline(x.tokens, c, k) : mk(decode(x.text), c, k)}
                    </T>,
                );
                return;
            }
            case "html":
                out.push(
                    <T key={k} selectable style={c.base}>
                        {mk(decode((t as Tokens.HTML).text.trim()), c, k)}
                    </T>,
                );
                return;
            default:
                if ((t as Tokens.Generic).raw?.trim())
                    out.push(
                        <T key={k} selectable style={c.base}>
                            {(t as Tokens.Generic).raw}
                        </T>,
                    );
        }
    });
    return out;
}

export const Markdown = memo(function Markdown({ text, size = 16, tone }: { text: string; size?: number; tone?: keyof Palette }) {
    const p = usePalette();
    const tokens = useMemo(() => {
        try {
            return marked.lexer(text, { gfm: true });
        } catch {
            return [{ type: "paragraph", raw: text, text, tokens: [{ type: "text", raw: text, text }] }] as Token[];
        }
    }, [text]);
    const q = useContext(FindQuery);
    const src = useContext(ImageSource);
    const c: Ctx = { p, q, qBg: findBg(p), src, shots: [], base: { fontSize: size, lineHeight: Math.round(size * 1.56), color: (tone ? p[tone] : p.fg) as string } };
    return <View style={{ gap: 12 }}>{blocks(tokens, c)}</View>;
});
