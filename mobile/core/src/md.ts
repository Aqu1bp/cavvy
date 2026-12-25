// Markdown as blocks and runs for Swift to draw: the window's lexer (marked) and its rules for text still arriving
// (settle), safe links, and paths that are files (gui/src/lib/markdown.ts). A finished block is worked out once.

import { Marked, type Token, type Tokens, type TokensList } from "marked";
import { hrefPath, numericColumn, openFence, parsePathRef, settle, type PathLookup } from "../../../gui/src/lib/markdown";

/** Text with its marks: bold, italic, struck, code; a link's address, or a file's path and line. `p`: a picture in a table's cell, by its path. */
export type Run = { t: string; b?: 1; i?: 1; s?: 1; c?: 1; a?: string; f?: string; l?: number; p?: string };
export type Md =
    | { k: "p" | "h"; n?: number; r: Run[] }
    | { k: "code"; lang: string; text: string; open?: 1 }
    | { k: "list"; n?: number; items: { check?: 0 | 1; md: Md[] }[] }
    | { k: "quote"; md: Md[] }
    | { k: "table"; head: Run[][]; rows: Run[][][]; right: boolean[] }
    | { k: "img"; f: string; alt: string }
    | { k: "hr" };

const md = new Marked({ gfm: true, breaks: false, async: false });

const ENTITY: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
/** The references the renderer writes, as characters. */
export const plain = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => ENTITY[e]!);
const LEAD = /^[(\[{"'<`]+/;
const TRAIL = /[)\]}"'>.,;:!?`]+$/;

class Reader {
    pending = new Set<string>();
    answers = new Map<string, string | null | undefined>();
    private refs = 0;
    constructor(private lookup?: PathLookup, private flow = false) {}

    private file(text: string, kind: "prose" | "code" | "target"): { f: string; l?: number } | undefined {
        if (!this.lookup || this.refs >= 200) return undefined;
        const ref = parsePathRef(text, kind);
        if (!ref) return undefined;
        this.refs++;
        const abs = this.lookup(ref.path);
        this.answers.set(ref.path, abs);
        if (abs === undefined) this.pending.add(ref.path);
        return abs ? { f: abs, ...(ref.line ? { l: ref.line } : {}) } : undefined;
    }

    private text(text: string, m: Omit<Run, "t">): Run[] {
        if (!this.lookup || m.a || m.f || !/[./]/.test(text)) return [{ t: text, ...m }];
        const out: Run[] = [];
        let held = "";
        for (const part of text.split(/(\s+)/)) {
            const lead = LEAD.exec(part)?.[0] ?? "";
            const trail = TRAIL.exec(part.slice(lead.length))?.[0] ?? "";
            const core = part.slice(lead.length, part.length - trail.length);
            const at = core && !core.includes("://") && !/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(core) ? this.file(core, "prose") : undefined;
            if (!at) { held += part; continue; }
            if (held + lead) out.push({ t: held + lead, ...m });
            out.push({ t: core, ...m, ...at });
            held = trail;
        }
        if (held) out.push({ t: held, ...m });
        return out;
    }

    /** A table's cell: its pictures are in it, among its words. */
    private cell(tokens: Token[]): Run[] {
        return parts(tokens).flatMap((x) => ("picture" in x ? [{ t: x.picture.text, p: x.path }] : this.inline(x.words)));
    }

    inline(tokens: Token[] | undefined, m: Omit<Run, "t"> = {}): Run[] {
        const out: Run[] = [];
        for (const t of tokens ?? []) {
            switch (t.type) {
                case "strong": out.push(...this.inline(t.tokens, { ...m, b: 1 })); break;
                case "em": out.push(...this.inline(t.tokens, { ...m, i: 1 })); break;
                case "del": out.push(...this.inline(t.tokens, { ...m, s: 1 })); break;
                case "br": out.push({ t: "\n", ...m }); break;
                case "codespan": {
                    const text = plain((t as Tokens.Codespan).text);
                    out.push({ t: text, ...m, c: 1, ...(m.a || m.f ? {} : this.file(text.trim(), "code")) });
                    break;
                }
                case "link": {
                    const href = (t as Tokens.Link).href.trim();
                    if (/^(https?:\/\/|mailto:)/i.test(href)) out.push(...this.inline(t.tokens, { ...m, a: href }));
                    else {
                        let at: { f: string; l?: number } | undefined;
                        if (href && !href.startsWith("#") && !/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(href)) try { at = this.file(decodeURI(href), "target"); } catch { /* not a path */ }
                        out.push(...this.inline(t.tokens, { ...m, ...at }));
                    }
                    break;
                }
                // One that isn't drawn (parts): its words. From the web it isn't loaded, as in the window: a link to it.
                case "image": {
                    const i = t as Tokens.Image, web = /^https?:/i.test(i.href) && !m.a && !m.f;
                    out.push({ t: i.text || (web ? i.href : "Image"), ...m, ...(web ? { a: i.href } : {}) });
                    break;
                }
                case "text":
                case "escape":
                    if ((t as Tokens.Text).tokens) out.push(...this.inline((t as Tokens.Text).tokens, m));
                    else {
                        const text = plain((t as Tokens.Text).text);
                        out.push(...this.text(this.flow ? text.replace(/\s*\n\s*/g, " ") : text, m));
                    }
                    break;
                default: out.push({ t: (t as { text?: string }).text ?? t.raw, ...m });
            }
        }
        return out;
    }

    /** A line's words (`words`) and its pictures, each where it's written. */
    private line(tokens: Token[], words: (r: Run[]) => void, out: Md[]) {
        const all = parts(tokens);
        for (const x of all) {
            if ("picture" in x) out.push({ k: "img", f: x.path, alt: x.picture.text });
            else {
                const r = this.inline(x.words), t = all.length > 1 ? trimmed(r) : r;
                if (t.length || all.length === 1) words(t);
            }
        }
    }

    blocks(tokens: Token[], streaming = false): Md[] {
        const out: Md[] = [];
        tokens.forEach((t, i) => {
            switch (t.type) {
                case "space":
                case "def":
                    return;
                case "heading":
                    return this.line((t as Tokens.Heading).tokens, (r) => out.push({ k: "h", n: (t as Tokens.Heading).depth, r }), out);
                case "hr": return void out.push({ k: "hr" });
                case "code": {
                    const c = t as Tokens.Code;
                    const open = streaming && i === tokens.length - 1 && !/(`{3,}|~{3,})\s*$/.test(c.raw.trimEnd());
                    return void out.push({ k: "code", lang: (c.lang ?? "").split(/\s/)[0]!, text: c.text, ...(open ? { open: 1 as const } : {}) });
                }
                case "blockquote": return void out.push({ k: "quote", md: this.blocks((t as Tokens.Blockquote).tokens) });
                case "list": {
                    const l = t as Tokens.List;
                    return void out.push({
                        k: "list",
                        ...(l.ordered ? { n: Number(l.start) || 1 } : {}),
                        items: l.items.map((it) => ({ ...(it.task ? { check: it.checked ? (1 as const) : (0 as const) } : {}), md: this.blocks(it.tokens.filter((x) => x.type !== "checkbox")) })),
                    });
                }
                case "table": {
                    const x = t as Tokens.Table;
                    return void out.push({ k: "table", head: x.header.map((c) => this.cell(c.tokens)), rows: x.rows.map((r) => r.map((c) => this.cell(c.tokens))), right: x.header.map((_, n) => x.align[n] === "right" || (!x.align[n] && numericColumn(x.rows.map((r) => r[n]?.text ?? "")))) });
                }
                case "html": return void out.push({ k: "p", r: [{ t: t.raw.trimEnd() }] });
                default: {
                    const inner = (t as Tokens.Paragraph).tokens ?? [];
                    return this.line(inner.length ? inner : [t], (r) => out.push({ k: "p", r }), out);
                }
            }
        });
        return out;
    }
}

/** The path of a picture drawn here: a file's (the window's rule), one whose name isn't written as an address's included ("100%.png"). */
function pathOf(i: Tokens.Image): string | undefined {
    try {
        decodeURI(i.href);
    } catch {
        return /^[a-z][a-z0-9+.-]*:/i.test(i.href) ? undefined : i.href;
    }
    return hrefPath(i.href)?.path;
}
/** A line's pictures, and the words between them. One in bold or a link's words splits those: what's around it stays bold, or the link. */
function parts(tokens: Token[]): ({ picture: Tokens.Image; path: string } | { words: Token[] })[] {
    const out: ReturnType<typeof parts> = [];
    const words = (t: Token) => {
        const last = out.at(-1);
        if (last && "words" in last) last.words.push(t);
        else out.push({ words: [t] });
    };
    for (const t of tokens) {
        const path = t.type === "image" ? pathOf(t as Tokens.Image) : undefined;
        if (path) out.push({ picture: t as Tokens.Image, path });
        else if (t.type === "strong" || t.type === "em" || t.type === "del" || t.type === "link") {
            const inner = parts(t.tokens ?? []);
            if (inner.some((x) => "picture" in x)) for (const x of inner) "picture" in x ? out.push(x) : words({ ...t, tokens: x.words } as Token);
            else words(t);
        } else words(t);
    }
    return out;
}
/** Without the space and line breaks a picture beside them left at either end. */
function trimmed(r: Run[]): Run[] {
    const out = r.map((x) => ({ ...x }));
    while (out.length && !(out[0]!.t = out[0]!.t.trimStart())) out.shift();
    while (out.length && !(out.at(-1)!.t = out.at(-1)!.t.trimEnd())) out.pop();
    return out;
}

type Kept = { md: Md[]; answers: [string, string | null | undefined][] };
const kept = new Map<string, Kept>();
let chars = 0;

/** One top-level block's text, read once while what's known of its paths stays the same. */
function read(raw: string, tokens: Token[], lookup: PathLookup | undefined, pending: Set<string>, streaming: boolean, links = "", flow = false): Md[] {
    const key = (lookup ? "f" : "-") + (flow ? "~" : "") + links + raw;
    const was = streaming ? undefined : kept.get(key);
    if (was && was.answers.every(([p, a]) => lookup?.(p) === a)) {
        for (const [p, a] of was.answers) if (a === undefined) pending.add(p);
        return was.md;
    }
    const r = new Reader(lookup, flow);
    const out = r.blocks(tokens, streaming);
    for (const p of r.pending) pending.add(p);
    if (!streaming) {
        if (!was) chars += key.length;
        kept.set(key, { md: out, answers: [...r.answers] });
        while (chars > 600_000) {
            const old = kept.keys().next().value!;
            kept.delete(old);
            chars -= old.length;
        }
    }
    return out;
}

/** What each reply still arriving was lexed as: only what follows its last blank line is lexed again. `links`: what "[docs]" stands for so far. */
const arriving = new Map<string, { text: string; from: number; tokens: Token[]; links: object }>();

/** `id`: the text's block, while it streams. `flow`: a file's, whose single line breaks aren't meant; a reply's are. `pending` is given the paths nobody has asked the server about yet. */
export function markdown(text: string, o: { streaming?: boolean; id?: string; lookup?: PathLookup; pending?: Set<string>; flow?: boolean } = {}): Md[] {
    const pending = o.pending ?? new Set<string>();
    try {
        let tokens: Token[];
        let links: object;
        let frozen = 0;
        if (o.streaming && o.id) {
            const was = arriving.get(o.id);
            const base = was && text.startsWith(was.text.slice(0, was.from)) ? was : { text: "", from: 0, tokens: [] as Token[], links: {} };
            const rest = settle(text.slice(base.from));
            const tail = openFence(rest) ?? md.lexer(rest);
            tokens = [...base.tokens, ...tail];
            links = { ...base.links, ...(tail as Partial<TokensList>).links };
            frozen = base.tokens.length;
            // Plain blocks with a blank line after them can't change any more.
            let at = base.from, keep = 0;
            for (let i = 0; i < tail.length - 2; i++) {
                at += tail[i]!.raw.length;
                if (tail[i]!.type === "space" || !/\n\n$/.test(text.slice(0, at)) || !["paragraph", "heading", "hr", "code"].includes(tail[i]!.type)) continue;
                keep = i + 1;
                arriving.set(o.id, { text, from: at, tokens: [...base.tokens, ...tail.slice(0, keep)], links });
            }
            if (!keep && !was) arriving.set(o.id, { text, from: 0, tokens: [], links: {} });
        } else {
            if (o.id) arriving.delete(o.id);
            const all = md.lexer(text);
            tokens = all;
            links = all.links;
        }
        // What "[docs]" stands for is this text's own.
        const own = Object.keys(links).length ? JSON.stringify(links) : "";
        return tokens.flatMap((t, i) => (t.type === "space" || t.type === "def" ? [] : read(`${t.type}\0${t.raw}`, [t], o.lookup, pending, Boolean(o.streaming) && i >= frozen && i === tokens.length - 1, own, o.flow)));
    } catch {
        return [{ k: "p", r: [{ t: text }] }];
    }
}
