import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

/** An empty commit gives Compare a starting point. Only ever called in the fixture's new folder. */
export function initProject(cwd: string) {
    const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "team guide.md"), "# Team guide\n");
    git("-c", "user.name=Test", "-c", "user.email=me@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Initial");
}
