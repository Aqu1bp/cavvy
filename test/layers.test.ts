import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join, normalize } from "path";

const ROOT = join(import.meta.dir, "..");
/** What both apps are built on. Everything above it imports from it, never the other way round. */
const CORE = ["agent", "auth", "backends", "browser", "computer", "config", "git", "github", "input", "keybindings", "lsp", "mcp", "permissions", "plugins", "providers", "simulator", "themes", "tools", "util"];
const ABOVE = /^(src\/(server|servers|sdk|link|ui|words|commands|index|headless)|gui|mobile|desktop-electron)\b/;

/** What a file takes from others as it runs: its imports of types alone left out. */
function runtimeImports(file: string): string[] {
    const { imports } = new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" }).scan(readFileSync(join(ROOT, file), "utf8"));
    return imports.filter((i) => i.path.startsWith(".")).map((i) => normalize(join(file, "..", i.path)));
}

test("the core takes nothing but types from what is above it", () => {
    const wrong = CORE.flatMap((dir) => [...new Bun.Glob(`src/${dir}/**/*.{ts,tsx}`).scanSync(ROOT)].flatMap((f) => runtimeImports(f).filter((i) => ABOVE.test(i)).map((i) => `${f} imports ${i}`)));
    expect(wrong).toEqual([]);
});

test("the server, and what it runs for, takes nothing but types from the terminal app", () => {
    // `cavvy servers` is a command in a terminal: it asks there.
    const wrong = ["server", "servers", "sdk", "link"].flatMap((dir) => [...new Bun.Glob(`src/${dir}/**/*.ts`).scanSync(ROOT)].filter((f) => f !== "src/servers/cli.ts").flatMap((f) => runtimeImports(f).filter((i) => /^src\/(ui|commands)\//.test(i)).map((i) => `${f} imports ${i}`)));
    expect(wrong).toEqual([]);
});

/** `files` and all that running them brings in: this repository's files, and the packages they name. */
function reached(files: string[]): { files: string[]; packages: string[] } {
    const seen = new Set<string>();
    const packages = new Set<string>();
    const next = [...files];
    while (next.length) {
        const file = next.pop()!;
        if (seen.has(file)) continue;
        seen.add(file);
        const { imports } = new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" }).scan(readFileSync(join(ROOT, file), "utf8"));
        for (const { path } of imports) {
            // The window's name for src/server (gui/tsconfig.json).
            const at = path.startsWith("@shared/") ? path.replace("@shared", "src/server") : path.startsWith(".") ? normalize(join(file, "..", path)) : undefined;
            if (at) next.push([".ts", ".tsx", "/index.ts"].map((end) => at + end).find((f) => existsSync(join(ROOT, f)))!);
            else packages.add(path);
        }
    }
    return { files: [...seen], packages: [...packages] };
}

test("the server takes nothing from the window; the words they share need neither", () => {
    const taken = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(ROOT)].flatMap((f) => runtimeImports(f).filter((i) => /^(gui|mobile|desktop-electron)\//.test(i)).map((i) => `${f} imports ${i}`));
    expect(taken).toEqual([]);
    // What a conversation says, for the window, the phone and the server's Find: no components, no state, nothing drawn.
    const { files, packages } = reached([...new Bun.Glob("src/words/*.ts").scanSync(ROOT)]);
    expect(files.filter((f) => !/^src\/(words|util|server\/protocol)\b/.test(f)).sort()).toEqual(["src/backends/plan-meter.ts", "src/providers/account-notice.ts", "src/server/plan-title.ts"]);
    expect(packages.sort()).toEqual(["entities", "marked"]);
});

test("every folder of src is in the core, or known to be above it", () => {
    const dirs = [...new Bun.Glob("src/*/").scanSync({ cwd: ROOT, onlyFiles: false })].map((d) => d.replace(/^src\/|\/$/g, "")).filter((d) => !d.includes("."));
    // servers: starts and reaches a server, which is the app itself. sdk: other programs' way in. link: a server's own client.
    // words: how a conversation reads, on what the protocol says of it.
    expect(dirs.filter((d) => !CORE.includes(d)).sort()).toEqual(["commands", "link", "sdk", "server", "servers", "ui", "words"]);
});

test("a request handler checks what it's sent rather than casting it", () => {
    const casts = [...new Bun.Glob("src/server/rpc/*.ts").scanSync(ROOT)].flatMap((f) =>
        readFileSync(join(ROOT, f), "utf8").split("\n").flatMap((l, i) => (/\bas any\b|\bas unknown as\b|\bp(\.\w+)? as\b|: any\b/.test(l.replace(/\/\/.*$/, "")) ? [`${f}:${i + 1} ${l.trim().slice(0, 100)}`] : [])));
    expect(casts).toEqual([]);
});

test("the protocol runs nowhere in particular: the windows and the phone bundle it", () => {
    const wrong = [...new Bun.Glob("src/server/protocol/*.ts").scanSync(ROOT)].flatMap((f) => runtimeImports(f).filter((i) => !i.startsWith("src/server/protocol/") && i !== "src/util/media").map((i) => `${f} imports ${i}`));
    expect(wrong).toEqual([]);
});
