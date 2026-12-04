import { transformSync } from "../../gui/node_modules/@babel/core/lib/index.js";
import solidPreset from "../../gui/node_modules/babel-preset-solid/index.js";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";

// A GUI component compiled with Solid's own reactivity (gui-render.ts's renderer uses Solid's server build, whose
// effects run once), drawing into plain objects: each inserted value is a slot, put before the node Solid gives it
// (as the DOM would), so text reads in order.
export type Node = { tag: string; props: Record<string, any>; children: any[] };
const resolve = (v: any): any => (typeof v === "function" ? resolve(v()) : v);
export const renderer = {
    ...solid, effect: solid.createRenderEffect, memo: solid.createMemo,
    createElement: (tag: string): Node => ({ tag, props: {}, children: [] }),
    createTextNode: (text: string) => text,
    insertNode: (parent: Node, child: unknown) => void parent.children.push(child),
    setProp: (n: Node, key: string, value: unknown) => (n.props[key] = value),
    insert: (parent: Node, value: unknown, marker?: unknown) => {
        const slot = { current: undefined as unknown };
        const at = marker == null ? -1 : parent.children.indexOf(marker);
        if (at < 0) parent.children.push(slot); else parent.children.splice(at, 0, slot);
        solid.createRenderEffect(() => { slot.current = resolve(value); });
    },
};
const flat = (v: any): any[] => { v = resolve(v); if (Array.isArray(v)) return v.flatMap(flat); if (v == null || v === false || v === true) return []; if (typeof v !== "object") return [String(v)]; if ("current" in v) return flat(v.current); return [v]; };
const kids = (n: Node) => n.children.flatMap(flat);
export const all = (n: Node): Node[] => [n, ...kids(n).filter((c) => typeof c === "object").flatMap(all)];
export const text = (n: Node): string => kids(n).map((c) => (typeof c === "object" ? text(c) : c)).join("");
export const node = (tag: string): Node => ({ tag, props: {}, children: [] });
export function component(src: string, name: string, deps: Record<string, unknown>) {
    const compiled = transformSync(src, { filename: `${name}.tsx`, parserOpts: { plugins: ["typescript", "jsx"] }, presets: [[solidPreset, { generate: "universal", moduleName: "test-renderer" }]], configFile: false, babelrc: false })!.code!;
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(compiled).replace(/import \{ ([\w$]+) as ([\w$]+) \} from "test-renderer";/g, "const $2 = renderer.$1;").replace(/^export /gm, "");
    const scope = { ...solid, renderer, ...deps };
    return new Function(...Object.keys(scope), `${js}; return ${name};`)(...Object.values(scope));
}

