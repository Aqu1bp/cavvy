import { readFileSync } from "node:fs";

/**
 * The values a component imports from `gui/src/lib`, loaded for real, by the names it uses (`a as b` gives `b`).
 * A fixture that compiles the component spreads these into its scope, so moving a rule from the component into a
 * lib module needs no change to the fixture. `skip`: modules the fixture stands in for itself (the clock, the platform).
 */
export async function libImports(component: URL, skip: string[] = []): Promise<Record<string, unknown>> {
    const source = readFileSync(component, "utf8");
    const scope: Record<string, unknown> = {};
    for (const [, names, from] of source.matchAll(/^import\s+\{([^}]*)\}\s+from\s+"(\.\.\/lib\/[\w./-]+)";/gm)) {
        if (skip.includes(from!)) continue;
        const mod = await import(new URL(`${from}.ts`, component).pathname);
        for (const part of names!.split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("type "))) {
            const [name, as = name] = part.split(/\s+as\s+/);
            if (name! in mod) scope[as!] = mod[name!];
        }
    }
    return scope;
}
