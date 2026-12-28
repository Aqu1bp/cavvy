// Bundles the phone's core (src/main.ts) as one script for JavaScriptCore, mobile/app/Script/core.js, and the
// highlighter (src/paint.ts), which runs beside it, as paint.js.
//
//   bun mobile/core/build.ts            once
//   bun mobile/core/build.ts --check    confirm neither script imports desktop views
//
// The window's own code goes in as it is, apart from the platform modules (STANDS_IN).

import { mkdirSync } from "fs";
import { dirname, join, relative, resolve, sep } from "path";

const here = import.meta.dir;
const root = resolve(here, "..", "..");
const gui = join(root, "gui", "src");
const out = join(root, "mobile", "app", "Script");

const STANDS_IN: Record<string, string> = {
    [join(gui, "lib", "platform")]: join(here, "src", "platform.ts"),
    [join(root, "src", "servers", "bounded-socket")]: join(here, "src", "bounded-socket.ts"),
    [join(root, "src", "tools", "lent")]: join(here, "src", "lent.ts"),
};
const solid = (p: string) => join(root, "gui", "node_modules", "solid-js", p);
/** Solid's browser builds: the default for a bundle with no page is its server's, where nothing reacts. */
const SOLID: Record<string, string> = { "solid-js": solid("dist/solid.js"), "solid-js/store": solid("store/dist/store.js"), "solid-js/web": solid("web/dist/web.js") };

export async function buildCore(o: { minify?: boolean; outdir?: string; entry?: string; name?: string } = {}): Promise<{ path: string; bytes: number }> {
    const dir = o.outdir ?? out;
    mkdirSync(dir, { recursive: true });
    const r = await Bun.build({
        entrypoints: [o.entry ?? join(here, "src", "main.ts")],
        outdir: dir,
        naming: o.name ?? "core.js",
        target: "browser",
        throw: false,
        format: "iife",
        minify: o.minify ?? true,
        sourcemap: "none",
        define: { "import.meta.env.VITE_CAVVY_URL": "undefined", "import.meta.env.VITE_CAVVY_TOKEN": "undefined", "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env": "({})", "import.meta.url": '"phone://core"' },
        plugins: [
            {
                name: "phone",
                setup(b) {
                    b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, "src", "server", `${a.path.slice(8)}.ts`) }));
                    b.onResolve({ filter: /^solid-js(\/|$)/ }, (a) => (SOLID[a.path] ? { path: SOLID[a.path]! } : undefined));
                    // What the window's own packages give, from its folder.
                    b.onResolve({ filter: /^marked$/ }, () => ({ path: Bun.resolveSync("marked", gui) }));
                    b.onResolve({ filter: /^\.\.?\// }, (a) => {
                        const path = resolve(dirname(a.importer), a.path).replace(/\.tsx?$/, "");
                        if (STANDS_IN[path]) return { path: STANDS_IN[path]! };
                        return undefined;
                    });
                    // Check resolved paths, including indirect imports and aliases. Move shared helpers
                    // to lib or state so the phone never needs to stub out a desktop renderer.
                    b.onLoad({ filter: /[\\/]components[\\/]|\.(?:jsx|tsx|css)$/ }, ({ path }) => {
                        if (path.startsWith(join(gui, "components") + sep) || (path.startsWith(gui + sep) && /\.(?:jsx|tsx|css)$/.test(path))) {
                            throw new Error(`Phone bundle imports desktop view ${relative(root, path)}`);
                        }
                        return undefined;
                    });
                },
            },
        ],
    });
    if (!r.success) throw new Error(r.logs.map(String).join("\n"));
    return { path: join(dir, o.name ?? "core.js"), bytes: r.outputs[0]!.size };
}

if (import.meta.main) {
    const [r, paint] = await Promise.all([buildCore(), buildCore({ entry: join(here, "src", "paint.ts"), name: "paint.js" })]);
    for (const x of [r, paint]) console.log(`${relative(root, x.path)}: ${Math.round(x.bytes / 1024)} KB`);
    if (process.argv.includes("--check")) console.log("No desktop views in either phone bundle.");
}
