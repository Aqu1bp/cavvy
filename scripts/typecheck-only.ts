// Typechecks a project that takes code from src/ and gui/, for its own files alone: `typecheck-only.ts <project> <folder>/`.
// What it takes is checked by those projects, with their own types (a browser's and Bun's disagree on a few).

import { join } from "path";

/**
 * What's wrong in `folder`, of what tsc said: undefined when nothing is. A tsc that didn't get to the end, or failed
 * without saying at what, checked nothing.
 */
export function ownErrors(run: { exitCode: number | null; signalCode?: string | null; stdout: string; stderr: string }, folder: string): string | undefined {
    let mine = false;
    let said = 0;
    const wrong = run.stdout.split("\n").filter((l) => {
        if (l.startsWith(" ")) return mine;
        if (/\berror TS\d+:/.test(l)) said++;
        return (mine = l.startsWith(folder) || l.startsWith("error"));
    });
    if (wrong.length) return wrong.join("\n");
    // 1 and 2 are tsc's own for errors found.
    const checked = !run.signalCode && !run.stderr.trim() && (run.exitCode === 0 || ((run.exitCode === 1 || run.exitCode === 2) && said > 0));
    return checked ? undefined : [`tsc didn't finish (${run.signalCode ?? `exit ${run.exitCode}`}).`, run.stderr.trim(), run.stdout.trim()].filter(Boolean).join("\n");
}

if (import.meta.main) {
    const root = join(import.meta.dir, "..");
    const [project, folder] = process.argv.slice(2) as [string, string];
    const run = Bun.spawnSync([join(root, "gui/node_modules/.bin/tsc"), "--noEmit", "--pretty", "false", "-p", project], { cwd: root });
    const wrong = ownErrors({ exitCode: run.exitCode, signalCode: run.signalCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() }, folder);
    if (wrong) console.log(wrong);
    process.exit(wrong ? 1 : 0);
}
