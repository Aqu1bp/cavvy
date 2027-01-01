import { expect, test } from "bun:test";
import { JsonLinesProcess } from "../src/backends/cli";
import { AcpNotSent, AcpRpc } from "../src/backends/acp/rpc";
import { ClaudeConnection } from "../src/backends/claude-live";
import { CodexAnswerError, CodexNotSent, Rpc, threadGone } from "../src/backends/codex";
import { agentCli } from "../src/backends/defs";
import { ControlTimeout, requestTiming } from "../src/backends/live/requests";
import type { BackendTurn, SessionHost } from "../src/backends/types";

test("only the named thread can be replaced after a Codex metadata read failure", () => {
    const prefix = "failed to read thread: thread-store internal error: failed to read session metadata C:\\Test\\rollout-2026-01-01T00-00-00-thr-a.jsonl: ";
    const invalid = new CodexAnswerError(prefix + "stream did not contain valid UTF-8", -32603);
    expect(threadGone(invalid, "thr-a")).toBe(true);
    expect(threadGone(invalid, "a")).toBe(false);
    expect(threadGone(new CodexAnswerError(prefix + "Permission denied", -32603), "thr-a")).toBe(false);
});

async function initializeWithClosedInput(script: string) {
    const proc = new JsonLinesProcess("/bin/sh", ["-c", script], { cwd: process.cwd() });
    try {
        const conn = new ClaudeConnection(proc, () => {}, { mode: () => "default" } as SessionHost, agentCli("claude-code")!,
            () => ({ t: { mode: "default", model: { id: "haiku" } } as BackendTurn }), new Map(), new Map(), true);
        // Make the write fail before the CLI gives its reason, regardless of process scheduling.
        proc.end();
        await conn.initialize();
    } finally {
        await proc.kill();
    }
}

test("Claude reports the missing conversation even if initialization can't be written", async () => {
    const message = "No conversation found with session ID: missing";
    const frame = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: [message] });
    await expect(initializeWithClosedInput(`cat >/dev/null; echo '${frame}'`)).rejects.toThrow(message);
});

test("Claude gives up on a failed initialization write even if stdout stays open", async () => {
    await expect(initializeWithClosedInput("exec sleep 30")).rejects.toThrow("closed its input before initialization");
});

// A CLI can lose its input before its output closes. Waiting for output would strand a prompt or
// approval response. Keep the process alive until Cavvy notices that the write failed.
for (const protocol of ["Codex", "ACP"]) {
    test(`${protocol} refuses a prompt when stdin has closed but stdout is still open`, async () => {
        const proc = new JsonLinesProcess("/bin/sh", ["-c", `exec 0<&-; echo '{"jsonrpc":"2.0","method":"ready"}'; exec sleep 30`], { cwd: process.cwd() });
        try {
            let ready!: () => void;
            const started = new Promise<void>((resolve) => (ready = resolve));
            const codex = protocol === "Codex";
            const rpc = codex ? new Rpc(proc, ready, async () => null) : new AcpRpc(proc, ready, async () => null);
            await started;
            expect(proc.hasExited).toBe(false);
            await expect(rpc.request(codex ? "turn/start" : "session/prompt", {})).rejects.toBeInstanceOf(codex ? CodexNotSent : AcpNotSent);
            await Promise.all([rpc.done, proc.exited]);
            expect(proc.hasExited).toBe(true);
        } finally {
            await proc.kill();
        }
    });
}

test("a late reply after Cavvy closes stdin lets Codex finish shutting down", async () => {
    const proc = new JsonLinesProcess("/bin/sh", ["-c", `echo '{"id":1,"method":"item/commandExecution/requestApproval"}'; cat >/dev/null; sleep 0.2; exit 0`], { cwd: process.cwd() });
    try {
        let replied = false;
        const rpc = new Rpc(proc, () => {}, async () => {
            proc.end();
            return { decision: "decline" };
        }, (dir) => { if (dir === "out") replied = true; });
        await rpc.done;
        expect(replied).toBe(true);
        expect(await proc.exited).toBe(0);
    } finally {
        await proc.kill();
    }
});

for (const protocol of ["Codex", "ACP", "Claude"]) {
    test(`${protocol} ends a process that can't receive the answer to a permission request`, async () => {
        const request = protocol === "Claude"
            ? { type: "control_request", request_id: "one", request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "tool", input: { command: "pwd" } } }
            : { jsonrpc: "2.0", method: protocol === "ACP" ? "session/request_permission" : "item/commandExecution/requestApproval", id: 1 };
        const proc = new JsonLinesProcess("/bin/sh", ["-c", `exec 0<&-; echo '${JSON.stringify(request)}'; exec sleep 30`], { cwd: process.cwd() });
        try {
            let asked = 0;
            const permission = async () => {
                asked++;
                return { allow: false, message: "No", stop: false };
            };
            const quiet = () => {};
            const conn = protocol === "Claude"
                ? new ClaudeConnection(proc, quiet, { permission, mode: () => "default" } as SessionHost, agentCli("claude-code")!, () => ({ t: { mode: "default", model: { id: "haiku" } } as BackendTurn }), new Map(), new Map())
                : protocol === "ACP" ? new AcpRpc(proc, quiet, permission) : new Rpc(proc, quiet, permission);
            await Promise.all([conn.done, proc.exited]);
            expect(asked).toBe(1);
        } finally {
            await proc.kill();
        }
    });
}

test("an ACP turn has no control deadline, and a late control response can't finish it", async () => {
    const proc = new JsonLinesProcess(process.execPath, ["-e", `
        console.log(JSON.stringify({jsonrpc:"2.0", method:"ready"}));
        for await (const line of console) {
            const request = JSON.parse(line);
            await Bun.sleep(200);
            console.log(JSON.stringify({jsonrpc:"2.0", id:request.id, result:request.method}));
        }
    `], { cwd: process.cwd() });
    const before = requestTiming.controlMs;
    try {
        let ready!: () => void;
        const started = new Promise<void>((resolve) => (ready = resolve));
        const rpc = new AcpRpc(proc, ready, async () => null);
        await started;
        requestTiming.controlMs = 100;
        await expect(rpc.request("session/set_mode", {})).rejects.toBeInstanceOf(ControlTimeout);
        expect(await rpc.request("session/prompt", {})).toBe("session/prompt");
    } finally {
        requestTiming.controlMs = before;
        await proc.kill();
    }
});
