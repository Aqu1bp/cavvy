// Code in a reply, coloured as the desktop colours it (gui/src/lib/highlight-core.ts): Shiki with its pure-JS regex
// engine and the CSS-variables theme, so each token says what it is (a keyword, a string…) and the palette gives the
// colour (theme.ts `syn`): another theme recolours it without highlighting again. Shiki and each grammar are required
// when first used (a grammar is a big object); results are kept by language and code.

import type { HighlighterCore, LanguageRegistration } from "shiki/core";

export type Kind = "keyword" | "string" | "comment" | "function" | "constant" | "parameter" | "punctuation" | "link";
export interface Piece {
    text: string;
    kind?: Kind;
    italic?: boolean;
    bold?: boolean;
}
/** Highlighted code: its lines, each a run of pieces. */
export type Lit = Piece[][];

type Grammars = () => LanguageRegistration[];

const GRAMMARS: Record<string, Grammars> = {
    // TSX colours the whole family (TypeScript, JavaScript, JSX): one grammar instead of four.
    tsx: () => require("shiki/langs/tsx.mjs").default,
    json: () => require("shiki/langs/json.mjs").default,
    python: () => require("shiki/langs/python.mjs").default,
    shellscript: () => require("shiki/langs/shellscript.mjs").default,
    swift: () => require("shiki/langs/swift.mjs").default,
    kotlin: () => require("shiki/langs/kotlin.mjs").default,
    java: () => require("shiki/langs/java.mjs").default,
    go: () => require("shiki/langs/go.mjs").default,
    rust: () => require("shiki/langs/rust.mjs").default,
    yaml: () => require("shiki/langs/yaml.mjs").default,
    toml: () => require("shiki/langs/toml.mjs").default,
    css: () => require("shiki/langs/css.mjs").default,
    sql: () => require("shiki/langs/sql.mjs").default,
    docker: () => require("shiki/langs/docker.mjs").default,
};

/** What a fence may call its language, to the grammar that colours it. */
const NAMES: Record<string, string> = {
    ts: "tsx", typescript: "tsx", tsx: "tsx", mts: "tsx", cts: "tsx", js: "tsx", javascript: "tsx", jsx: "tsx", mjs: "tsx", cjs: "tsx",
    json: "json", jsonc: "json", json5: "json",
    py: "python", python: "python",
    sh: "shellscript", bash: "shellscript", zsh: "shellscript", shell: "shellscript", shellscript: "shellscript", console: "shellscript",
    swift: "swift", kt: "kotlin", kotlin: "kotlin", java: "java", go: "go", golang: "go", rs: "rust", rust: "rust",
    yml: "yaml", yaml: "yaml", toml: "toml", css: "css", sql: "sql", dockerfile: "docker", docker: "docker",
};

/** The grammar for a fence's language, if one's bundled. */
export const grammarFor = (lang?: string) => (lang ? NAMES[lang.toLowerCase()] : undefined);

/** Past this, code is shown as it is: colouring it would hold up the app. */
const LONGEST = 30_000;
/** Results kept, newest last. */
const KEEP = 200;

let core: Promise<HighlighterCore> | undefined;
const loaded = new Map<string, Promise<void>>();
/** By language and code: what it came to, or null when it couldn't be coloured. */
const done = new Map<string, Lit | null>();

function highlighter(): Promise<HighlighterCore> {
    core ??= (async () => {
        const { createHighlighterCore, createCssVariablesTheme } = require("shiki/core") as typeof import("shiki/core");
        const { createJavaScriptRegexEngine } = require("shiki/engine/javascript") as typeof import("shiki/engine/javascript");
        const theme = createCssVariablesTheme({ name: "cavvy", variablePrefix: "--shiki-", variableDefaults: {}, fontStyle: true });
        return createHighlighterCore({ themes: [theme], langs: [], engine: createJavaScriptRegexEngine({ forgiving: true }) });
    })();
    return core;
}

const KINDS = new Set<string>(["keyword", "string", "comment", "function", "constant", "parameter", "punctuation", "link"]);

function kindOf(color: string | undefined): Kind | undefined {
    const m = color && /--shiki-token-([a-z]+)(-expression)?/.exec(color);
    return m && KINDS.has(m[1]!) ? (m[1] as Kind) : undefined;
}

const keyOf = (code: string, grammar: string) => `${grammar}\0${code}`;

/** What `code` came to already, if it's been coloured (null: it couldn't be). */
export const litBefore = (code: string, grammar: string): Lit | null | undefined => done.get(keyOf(code, grammar));

/** `code` coloured with `grammar` (grammarFor), or null when it can't be. */
export async function light(code: string, grammar: string): Promise<Lit | null> {
    const key = keyOf(code, grammar);
    const had = done.get(key);
    if (had !== undefined) return had;
    let lit: Lit | null = null;
    const grammars = GRAMMARS[grammar];
    if (grammars && code.length <= LONGEST) {
        try {
            const hl = await highlighter();
            let ready = loaded.get(grammar);
            if (!ready) loaded.set(grammar, (ready = hl.loadLanguage(...grammars())));
            await ready;
            const name = grammars()[0]?.name ?? grammar;
            lit = hl.codeToTokensBase(code, { lang: name, theme: "cavvy" }).map((line) => {
                const out: Piece[] = [];
                for (const t of line) {
                    const piece: Piece = { text: t.content, kind: kindOf(t.color), italic: ((t.fontStyle ?? 0) & 1) !== 0 || undefined, bold: ((t.fontStyle ?? 0) & 2) !== 0 || undefined };
                    const last = out[out.length - 1];
                    // Runs of one kind are one piece: fewer texts to draw.
                    if (last && last.kind === piece.kind && last.italic === piece.italic && last.bold === piece.bold) last.text += piece.text;
                    else out.push(piece);
                }
                return out;
            });
        } catch {
            lit = null;
        }
    }
    done.set(key, lit);
    if (done.size > KEEP) done.delete(done.keys().next().value!);
    return lit;
}
