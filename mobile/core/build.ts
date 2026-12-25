// Bundles the phone's core (src/main.ts) as one script for JavaScriptCore, mobile/app/Script/core.js, and the
// highlighter (src/paint.ts), which runs beside it, as paint.js.
//
//   bun mobile/core/build.ts            once
//   bun mobile/core/build.ts --check    says what the bundle takes from the GUI's components (should be little)
//
// The window's own code goes in as it is, but for three files that say where it runs (STANDS_IN).

import { mkdirSync } from "fs";
import { dirname, join, relative, resolve } from "path";

const here = import.meta.dir;
const root = resolve(here, "..", "..");
const gui = join(root, "gui", "src");
const out = join(root, "mobile", "app", "Script");

const STANDS_IN: Record<string, string> = {
    [join(gui, "lib", "platform")]: join(here, "src", "platform.ts"),
    [join(gui, "components", "Servers")]: join(here, "src", "servers-ui.ts"),
    [join(root, "src", "servers", "bounded-socket")]: join(here, "src", "bounded-socket.ts"),
    [join(root, "src", "tools", "lent")]: join(here, "src", "lent.ts"),
};
const solid = (p: string) => join(root, "gui", "node_modules", "solid-js", p);
/** Solid's browser builds: the default for a bundle with no page is its server's, where nothing reacts. */
const SOLID: Record<string, string> = { "solid-js": solid("dist/solid.js"), "solid-js/store": solid("store/dist/store.js"), "solid-js/web": solid("web/dist/web.js") };

export async function buildCore(o: { minify?: boolean; outdir?: string; entry?: string; name?: string } = {}): Promise<{ path: string; bytes: number; components: string[] }> {
    const components = new Set<string>();
    const dir = o.outdir ?? out;
    mkdirSync(dir, { recursive: true });
    const r = await Bun.build({
        entrypoints: [o.entry ?? join(here, "src", "main.ts")],
        outdir: dir,
        naming: o.name ?? "core.js",
        target: "browser",
        format: "iife",
        minify: o.minify ?? true,
        sourcemap: "none",
        define: { "import.meta.env.VITE_CAVVY_URL": "undefined", "import.meta.env.VITE_CAVVY_TOKEN": "undefined", "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env": "({})", "import.meta.url": '"phone://core"' },
        plugins: [
            {
                name: "phone",
                setup(b) {
                    b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, "src", "server", `${a.path.slice(8)}.ts`) }));
                    b.onResolve({ filter: /^@words\// }, (a) => ({ path: join(root, "src", "words", `${a.path.slice(7)}.ts`) }));
                    b.onResolve({ filter: /^solid-js(\/|$)/ }, (a) => (SOLID[a.path] ? { path: SOLID[a.path]! } : undefined));
                    // The other shell's bridges, icons and the terminal's screen: never reached on a phone.
                    b.onResolve({ filter: /^(@tauri-apps\/|lucide-solid|@xterm\/|shiki$)/ }, (a) => ({ path: a.path, namespace: "none" }));
                    // The words' own package, for the phone's Markdown too.
                    b.onResolve({ filter: /^marked$/ }, () => ({ path: Bun.resolveSync("marked", root) }));
                    b.onResolve({ filter: /\?(worker|url)/ }, (a) => ({ path: a.path, namespace: "none" }));
                    b.onResolve({ filter: /^\.\.?\// }, (a) => {
                        const path = resolve(dirname(a.importer), a.path).replace(/\.tsx?$/, "");
                        if (STANDS_IN[path]) return { path: STANDS_IN[path]! };
                        if (path.startsWith(join(gui, "components"))) components.add(`${relative(gui, path)} (from ${relative(root, a.importer)})`);
                        return undefined;
                    });
                    b.onLoad({ filter: /.*/, namespace: "none" }, () => ({ contents: "module.exports = new Proxy({}, { get: () => () => null });", loader: "js" }));
                    // Components are taken for the functions beside them: what they draw is never asked for.
                    b.onLoad({ filter: /\.tsx$/ }, async (a) => ({
                        contents: `const __none = () => null;\n${new Bun.Transpiler({ loader: "tsx", tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__none", jsxFragmentFactory: "__none" } } as never }).transformSync(await Bun.file(a.path).text())}`,
                        loader: "js",
                    }));
                    b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
                },
            },
        ],
    });
    if (!r.success) throw new Error(r.logs.map(String).join("\n"));
    return { path: join(dir, o.name ?? "core.js"), bytes: r.outputs[0]!.size, components: [...components].sort() };
}

if (import.meta.main) {
    const [r, paint] = await Promise.all([buildCore(), buildCore({ entry: join(here, "src", "paint.ts"), name: "paint.js" })]);
    for (const x of [r, paint]) console.log(`${relative(root, x.path)}: ${Math.round(x.bytes / 1024)} KB`);
    if (process.argv.includes("--check")) console.log(r.components.join("\n"));
}
