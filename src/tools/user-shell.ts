import type { Agent } from "../agent/agent";
import type { ToolState } from "./types";
import { childEnv, runShell } from "./bash";
import { lineRedactor, redact } from "../util/redact";
import { SESSION_VAR } from "../util/session-processes";

interface UserShell {
    state: Pick<ToolState, "cwd">;
    sessionId: string;
    env?: Record<string, string>;
    signal: AbortSignal;
    agent: () => Pick<Agent, "cwdChanged" | "addReminder"> | undefined;
    onOutput?: (text: string) => void;
}

/** The person's own !command. Only the shell gets the original text. */
export function userShell(command: string) {
    const display = redact(command);
    async function run(o: UserShell) {
        const { onOutput } = o;
        const lines = lineRedactor();
        const { output, newCwd, exitCode, aborted, timedOut } = await runShell({
            command,
            cwd: o.state.cwd,
            timeoutMs: 120_000,
            signal: o.signal,
            // Keep the process tied to its session. Secrets given to the agent's Bash tool stay there.
            env: { ...childEnv(o.env), [SESSION_VAR]: o.sessionId },
            onData: onOutput && ((chunk) => {
                const ready = lines(chunk);
                if (ready) onOutput(ready);
            }),
        });
        const out = redact(output.replace(/\s+$/, ""));
        const agent = o.agent();
        if (newCwd && newCwd !== o.state.cwd) {
            const from = o.state.cwd;
            o.state.cwd = newCwd;
            void agent?.cwdChanged(from);
        }
        const text = `<bash-input>${display}</bash-input>\n<bash-stdout>${out.slice(0, 20_000)}</bash-stdout>${exitCode ? `\n<bash-exit-code>${exitCode}</bash-exit-code>` : ""}`;
        agent?.addReminder(`The user ran a shell command themselves (output shown to them):\n${text}`);
        return { output: out, exitCode, aborted, timedOut };
    }
    return { display, run };
}
