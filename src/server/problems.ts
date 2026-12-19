// The problems log of a process that serves sessions (`cavvy serve`, a server's `cavvy host run`): what it's told
// went wrong, and what it would otherwise only print as it goes (src/util/problems.ts).

import { APP_VERSION, paths } from "../config/paths";
import { thisBuild, UNKNOWN_BUILD } from "../servers/build";
import { errorProblem, ProblemLog, problemsFile } from "../util/problems";

/** This process's log. An exception nothing catches is kept from here on: the process still ends as it would have, saying what it says. */
export function processProblems(source: "server" | "host"): ProblemLog {
    const problems = new ProblemLog({
        file: () => problemsFile(paths.logs()),
        source,
        version: APP_VERSION,
        build: () => {
            const build = thisBuild();
            return build === UNKNOWN_BUILD ? undefined : build;
        },
    });
    process.on("uncaughtExceptionMonitor", (e) => problems.record(errorProblem(e, "Uncaught exception")));
    process.on("exit", () => problems.flush());
    return problems;
}

/** From here on, a promise nobody waited for is said in the log and kept, and the process goes on. */
export function keepRejections(problems: ProblemLog, log: (msg: string) => void) {
    process.on("unhandledRejection", (e) => {
        log(`internal error: ${(e as Error)?.stack ?? String(e)}`);
        problems.record(errorProblem(e, "Unhandled rejection"));
    });
}
