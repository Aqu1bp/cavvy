// A file extension and a Markdown language tag name the same language. Renderers
// choose a grammar they have for it (the terminal has a smaller set).
const languages = {
    typescript: "ts mts cts", tsx: "", javascript: "js mjs cjs", jsx: "",
    json: "ipynb", jsonc: "", json5: "", markdown: "md", mdx: "",
    python: "py py3 pyw", rust: "rs", go: "golang", ruby: "rb rake gemspec",
    java: "", kotlin: "kt kts", swift: "", c: "h", cpp: "c++ cc cxx hpp hh hxx",
    csharp: "cs c#", "objective-c": "objc m mm", groovy: "gradle", php: "",
    shellscript: "sh bash zsh shell console fish ksh env dotenv", powershell: "ps1", bat: "cmd",
    yaml: "yml", toml: "", html: "htm xhtml", css: "", scss: "sass", less: "",
    sql: "psql pgsql mysql sqlite", vue: "", svelte: "", astro: "", lua: "",
    elixir: "ex exs", zig: "", dart: "", scala: "", graphql: "gql", proto: "",
    xml: "svg plist", ini: "", hcl: "", terraform: "tf", nix: "", r: "",
    julia: "jl", haskell: "hs", ocaml: "ml", clojure: "clj", erlang: "erl",
    dockerfile: "docker", make: "makefile gnumakefile mk", diff: "patch",
    perl: "pl", prisma: "", solidity: "sol", cmake: "", latex: "tex", regexp: "",
};

export type CodeLanguage = keyof typeof languages;

let aliases: Map<string, CodeLanguage> | undefined;

export function codeLanguage(tag: string | undefined): CodeLanguage | undefined {
    if (!tag) return undefined;
    if (!aliases) {
        aliases = new Map();
        for (const name of Object.keys(languages) as CodeLanguage[]) {
            aliases.set(name, name);
            const other = languages[name];
            if (other) for (const alias of other.split(" ")) aliases.set(alias, name);
        }
    }
    return aliases.get(tag.trim().toLowerCase());
}

export function langOf(path: string): CodeLanguage | undefined {
    const name = path.slice(1 + Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))).toLowerCase();
    if (name === "dockerfile" || name.startsWith("dockerfile.")) return "dockerfile";
    if (name === "makefile" || name === "gnumakefile") return "make";
    if (name === ".env" || name.startsWith(".env.") || name === ".bashrc" || name === ".zshrc" || name === ".profile") return "shellscript";
    const dot = name.lastIndexOf(".");
    return dot < 0 ? undefined : codeLanguage(name.slice(dot + 1));
}
