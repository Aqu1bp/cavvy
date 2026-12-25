// The check that a folder's own files typecheck: a tsc that didn't get to the end isn't a pass.
import { expect, test } from "bun:test";
import { ownErrors } from "../scripts/typecheck-only";

const run = (o: Partial<Parameters<typeof ownErrors>[0]>) => ownErrors({ exitCode: 0, stdout: "", stderr: "", ...o }, "test/");

test("what's wrong in the folder is said, what's wrong outside it isn't", () => {
    const mine = "test/a.test.ts(1,2): error TS2322: Type 'x'.\n  More of it.";
    const theirs = "gui/src/b.ts(3,4): error TS2304: Cannot find name.\n  And more.";
    expect(run({ exitCode: 2, stdout: `${theirs}\n${mine}\n` })).toBe(mine);
    expect(run({ exitCode: 2, stdout: `${theirs}\n` })).toBeUndefined();
    expect(run({})).toBeUndefined();
    expect(run({ exitCode: 1, stdout: "error TS5083: Cannot read file 'tsconfig.test.json'.\n" })).toContain("TS5083");
});

test("a tsc that failed without saying at what, or was stopped, checked nothing", () => {
    expect(run({ exitCode: 1, stderr: "Cannot find module 'typescript'" })).toContain("Cannot find module");
    expect(run({ exitCode: 134, stdout: "gui/src/b.ts(3,4): error TS2304: Cannot find name.\n" })).toContain("exit 134");
    expect(run({ exitCode: null, signalCode: "SIGKILL" })).toContain("SIGKILL");
    expect(run({ exitCode: 2 })).toContain("exit 2");
});
