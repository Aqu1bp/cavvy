import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

/** One tracked file gives Compare a starting point and Changes two hunks. Only ever called in the fixture's new folder. */
export function initProject(cwd: string) {
    const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "team guide.md"), "# Team guide\n");
    const path = join(cwd, "context.txt");
    const lines = Array.from({ length: 39 }, (_, i) => `Context row ${i + 1}\n`);
    writeFileSync(path, lines.join(""));
    git("add", "--", "context.txt");
    git("-c", "user.name=Test", "-c", "user.email=me@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "Initial");
    lines[7] = "First edit\n";
    lines[29] = "Second edit\n";
    writeFileSync(path, lines.join(""));
}
