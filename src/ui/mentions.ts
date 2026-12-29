// The first terminal completion needs a list before the key handler returns.
// Server callers use FileIndex.searchSoon, which never blocks on git.
import { spawnSync } from "bun";
import { FileIndex } from "../agent/mentions";
import { gitArgv, gitEnv } from "../util/git";

function list(cwd: string) {
    const r = spawnSync(gitArgv(["ls-files", "-co", "--exclude-standard"]), { cwd, stdout: "pipe", stderr: "ignore", timeout: 3000, env: gitEnv() });
    return r.exitCode === 0 ? r.stdout.toString() : undefined;
}

export class TerminalFiles extends FileIndex {
    search(query: string, limit = 12): string[] {
        return this.searchNow(query, limit, list);
    }
}
