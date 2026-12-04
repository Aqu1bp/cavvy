import { readFileSync } from "node:fs";

/**
 * The values a GUI file (a component, a state module) imports from `gui/src/lib`, loaded for real, by the names it
 * uses (`a as b` gives `b`). A fixture that compiles the file spreads these into its scope, so moving a rule from the
 * file into a lib module needs no change to the fixture. `skip`: modules the fixture stands in for itself (the clock,
 * the platform), as the file imports them ("../lib/clock").
 */
export async function libImports(file: URL, skip: string[] = []): Promise<Record<string, unknown>> {
    const source = readFileSync(file, "utf8");
    const scope: Record<string, unknown> = {};
    for (const [, names, from] of source.matchAll(/^import\s+\{([^}]*)\}\s+from\s+"((?:\.\.\/)+lib\/[\w./-]+)";/gm)) {
        if (skip.includes(from!)) continue;
        // One that can't load outside the app (it needs the DOM) is left to the fixture, as skipped ones are.
        const mod = await import(new URL(`${from}.ts`, file).pathname).catch(() => undefined);
        if (!mod) continue;
        for (const part of names!.split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("type "))) {
            const [name, as = name] = part.split(/\s+as\s+/);
            if (name! in mod) scope[as!] = mod[name!];
        }
    }
    return scope;
}
