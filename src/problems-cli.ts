// `cavvy problems`: what Cavvy noticed going wrong, from the log it keeps on this machine (src/util/problems.ts,
// docs/problems.md), or from a server's.

import { APP_NAME, paths } from "./config/paths";
import { formatProblems, groupProblems, parseProblems, readProblems, sessionHash, type ProblemEntry } from "./util/problems";

export const PROBLEMS_HELP = `Usage:
  ${APP_NAME} problems                  what went wrong in Cavvy on this machine: the same problem once, with how
                                  often and when, the latest first
      --json                      as JSON, with whole stacks
      --server <name>             what went wrong on that server
      --session <id>              only what happened in that session

Kept on this machine only, in logs/problems.jsonl in Cavvy's folder.`;

export async function problemsCommand(args: string[]): Promise<number> {
    let json = false;
    let server: string | undefined;
    let session: string | undefined;
    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        const value = () => {
            const v = args[++i];
            if (!v || v.startsWith("-")) {
                process.stderr.write(`${APP_NAME}: ${a} needs a value\n`);
                process.exit(1);
            }
            return v;
        };
        if (a === "--json") json = true;
        else if (a === "--server") server = value();
        else if (a === "--session") session = value();
        else {
            const help = a === "-h" || a === "--help";
            (help ? process.stdout : process.stderr).write(PROBLEMS_HELP + "\n");
            return help ? 0 : 1;
        }
    }
    let entries: ProblemEntry[];
    if (server) {
        const text = await (await import("./servers/cli")).serverProblems(server);
        if (text === undefined) return 1;
        entries = parseProblems(text);
    } else entries = readProblems(paths.logs());
    if (session) {
        const hash = sessionHash(session);
        entries = entries.filter((e) => e.session === hash);
    }
    const groups = groupProblems(entries);
    process.stdout.write((json ? JSON.stringify(groups, null, 2) : formatProblems(groups)) + "\n");
    return 0;
}
