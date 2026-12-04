import { describe, expect, test } from "bun:test";
import type { Block } from "../src/server/protocol";
import { edited } from "../mobile/src/git/turn-edits";

const edit = (path: string, added: number, removed = 0): Block => ({ t: "tool", id: path + added, name: "Edit", input: {}, status: "ok", diff: { path, status: "modified", added, removed, hunks: [] } }) as unknown as Block;

describe("the phone's changed-files line under a turn", () => {
    test("counts edits in the session's folder, once per file", () => {
        expect(edited([edit("/r/a.ts", 3, 1), edit("/r/a.ts", 2), edit("/r/sub/b.ts", 1)], "/r")).toEqual({ files: 2, added: 6, removed: 1 });
    });
    test("leaves out what the CLI wrote outside it, such as its plan", () => {
        expect(edited([edit("/r/a.ts", 7), edit("/home/me/.claude/plans/p.md", 20, 1)], "/r")).toEqual({ files: 1, added: 7, removed: 0 });
    });
    test("a folder whose name starts the same isn't inside", () => {
        expect(edited([edit("/r-other/a.ts", 1)], "/r")).toEqual({ files: 0, added: 0, removed: 0 });
    });
});
