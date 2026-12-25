import { expect, test } from "bun:test";
import { JsonLinesProcess, stderrByName } from "../src/backends/cli";

// A process that writes two results and exits, leaving a child that holds stdout open for 5 s.
const script = `echo '{"n":1}'; echo '{"n":2}'; (sleep 5) & exit 0`;

test("after the process exits, everything it wrote is read even by a slow reader, then reading ends once output goes quiet", async () => {
    const proc = new JsonLinesProcess("/bin/sh", ["-c", script], { cwd: process.cwd(), env: process.env as Record<string, string> });
    const started = Date.now();
    const seen: unknown[] = [];
    for await (const m of proc.messages({ quietAfterExitMs: 100 })) {
        seen.push(m);
        // Slower than the quiet period: what was already written must still come.
        await Bun.sleep(400);
    }
    expect(seen).toEqual([{ n: 1 }, { n: 2 }]);
    // The child holds stdout for 5 s; reading ended long before.
    expect(Date.now() - started).toBeLessThan(3000);
    await proc.kill();
});

test("without the option, reading waits for stdout to end", async () => {
    const proc = new JsonLinesProcess("/bin/sh", ["-c", `echo '{"n":1}'; (sleep 1) & exit 0`], { cwd: process.cwd(), env: process.env as Record<string, string> });
    const started = Date.now();
    const seen: unknown[] = [];
    for await (const m of proc.messages()) seen.push(m);
    expect(seen).toEqual([{ n: 1 }]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
});

// How Antigravity's log reaches Cavvy (agy acp --log-file /dev/stderr): the CLI opens its own stderr by name.
test("a log a CLI writes to /dev/stderr is read line by line, and isn't taken for why it stopped", async () => {
    const log = `I1224 14:09:55.983484     388 x.go:5] signed in as someone`;
    const { bin, args } = stderrByName("/bin/sh", ["-c", `echo '${log}' >> /dev/stderr; echo 'error: no such model' >&2; printf 'E1224 14:09:56.1 half a li' >> /dev/stderr; sleep 0.2; exit 1`])!;
    const proc = new JsonLinesProcess(bin, args, { cwd: process.cwd(), env: process.env as Record<string, string> });
    const lines: string[] = [];
    proc.onStderrLine = (l) => lines.push(l);
    await proc.stderrEnded;
    expect(lines).toEqual([log, "error: no such model"]);
    expect(proc.stderr()).toBe("error: no such model\n");
    await proc.exited;
});

// Linux only in use; bash does the same on a Mac.
test("a command given a pipe for its stderr is still the process that's started, and gets its arguments as they are", async () => {
    const { bin, args } = stderrByName("/bin/sh", ["-c", `echo "{\\"pid\\":$$,\\"args\\":$#}"; echo "said $1" >> /dev/stderr; exec /bin/sleep 30`, "sh", "a 'b' $HOME", "c"], "linux")!;
    // Whatever PATH the CLI is given: what passes its stderr on isn't looked for there.
    const proc = new JsonLinesProcess(bin, args, { cwd: process.cwd(), env: { ...(process.env as Record<string, string>), PATH: "." } });
    const line = new Promise<string>((r) => (proc.onStderrLine = r));
    const it = proc.messages()[Symbol.asyncIterator]();
    expect((await it.next()).value).toEqual({ pid: proc.pid, args: 2 });
    expect(await line).toBe("said a 'b' $HOME");
    await proc.kill();
    // What passed its stderr on ends with it.
    await proc.stderrEnded;
    expect(proc.stderr()).toBe("said a 'b' $HOME\n");
});

test("a long unfinished line: its end is kept as it is, and still not taken for a word of the log's", async () => {
    const run = async (line: string) => {
        const proc = new JsonLinesProcess("/bin/sh", ["-c", `printf '%s' "$LINE" >&2`], { cwd: process.cwd(), env: { ...(process.env as Record<string, string>), LINE: line } });
        await proc.stderrEnded;
        return proc.stderr();
    };
    const said = `error: ${"ab ".repeat(8000)}`;
    expect(await run(said)).toBe(said.slice(-16_000));
    expect(await run(`I1224 14:09:55.983484     388 x.go:5] ${"ab ".repeat(8000)}`)).toBe("");
});
