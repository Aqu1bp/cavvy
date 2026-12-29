// New shared logic should be usable without a terminal or an installed graphical client.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve, relative, sep } from "node:path";

const root = join(import.meta.dir, "..");
const terminal = /^src\/(?:ui\/|commands\/|(?:index|problems-cli|keybindings\/tui|servers\/cli)(?:\.ts)?$)/;
const graphical = /^(?:gui|mobile|desktop|desktop-electron)\//;

test("the core has no runtime imports from the terminal, desktop or phone", () => {
    const parse = new Bun.Transpiler({ loader: "ts" });
    const leaks: string[] = [];
    for (const name of new Bun.Glob("src/**/*.ts").scanSync({ cwd: root })) {
        const path = name.split(sep).join("/");
        if (terminal.test(path)) continue;
        const file = join(root, path);
        for (const { path: spec } of parse.scanImports(readFileSync(file, "utf8"))) {
            if (!spec.startsWith(".")) continue;
            const target = relative(root, resolve(dirname(file), spec)).split(sep).join("/");
            if (terminal.test(target) || graphical.test(target)) leaks.push(`${path} imports ${spec}`);
        }
    }
    expect(leaks).toEqual([]);
});
