// The problems log (src/util/problems.ts): what each part of Cavvy that notices a failure writes there, what's
// taken out of it first, how big it gets, and what `cavvy problems` makes of it.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { secretsSnapshot } from "./helpers/secrets";

const iso = isolate();
// What its tests register (a server's token, problemsReady's) goes with the file: bun runs the next one in this process.
const restoreSecrets = await secretsSnapshot();
const { errorProblem, formatProblems, groupProblems, parseProblems, ProblemLog, problemsFile, readProblems, sessionHash } = await import("../src/util/problems");
const { scrub, whole } = await import("../src/util/scrub");
const { registerSecret, unregisterSecret } = await import("../src/util/redact");
const { startServer } = await import("../src/server/server");
import type { ProblemEntry, Problem } from "../src/util/problems";

afterAll(() => {
    restoreSecrets();
    iso.cleanup();
});

const KEY = `sk-ant-api03-${"k".repeat(40)}`;
const REPO = join(import.meta.dir, "..");

/** A log in a folder of its own, at a time the test moves. */
function log(o: { source?: "server" | "host" | "main" | "window"; maxBytes?: number; build?: string } = {}) {
    const dir = tempDir("cavvy-problems-");
    const clock = { now: Date.parse("2026-12-03T10:00:00Z") };
    const problems = new ProblemLog({ file: () => problemsFile(dir), source: o.source ?? "server", version: "1.2.3", build: () => o.build, now: () => clock.now, maxBytes: o.maxBytes });
    return { dir, clock, problems, entries: () => readProblems(dir), file: problemsFile(dir) };
}

describe("what's kept of a problem", () => {
    test("when, which version and build, where from, what and where it was thrown", () => {
        const l = log({ build: "abc123def456" });
        l.problems.record(errorProblem(new TypeError("no such thing"), "session.open"));
        const [e] = l.entries();
        expect(e).toMatchObject({ t: "2026-12-03T10:00:00.000Z", v: "1.2.3", build: "abc123def456", source: "server", message: "session.open: TypeError: no such thing" });
        // Where, without saying what again.
        expect(e!.stack).toMatch(/^\s+at /);
        expect(e!.stack).not.toContain("no such thing");
        // Only its owner reads it.
        expect(statSync(l.file).mode & 0o777).toBe(0o600);
    });

    test("no key, no home folder, no email address, no machine's address, no account id", () => {
        const l = log();
        const mine = join(homedir(), "work", "notes.txt");
        l.problems.record({
            message: `Couldn't read /Users/alice/work/notes.txt or ${mine} with ${KEY}, for alice@example.com (account 3f2b8c1e-7a4d-4e5f-9b6a-1c2d3e4f5a6b) on dev@203.0.113.7`,
            stack: `    at read (/home/bob/cavvy/src/x.ts:1:2)\n    at C:\\Users\\Carol\\cavvy\\y.ts:3:4`,
        });
        const text = readFileSync(l.file, "utf8");
        for (const gone of [KEY, "alice", "bob", "Carol", homedir(), "example.com", "3f2b8c1e", "203.0.113.7"]) expect(text).not.toContain(gone);
        const [e] = l.entries();
        expect(e!.message).toBe("Couldn't read ~/work/notes.txt or ~/work/notes.txt with [REDACTED anthropic-key], for <email> (account <id>) on <email>");
        expect(e!.stack).toBe("    at read (~/cavvy/src/x.ts:1:2)\n    at ~\\cavvy\\y.ts:3:4");
    });

    test("a version isn't taken for an address, nor this machine's own for another's", () => {
        expect(scrub("bun@1.4.4 listening on 127.0.0.1:4100, not 10.0.0.12")).toBe("bun@1.4.4 listening on 127.0.0.1:4100, not <address>");
        expect(scrub("bun@1 at x (src/a.ts:12:34)")).toBe("bun@1 at x (src/a.ts:12:34)");
    });

    test("an ssh account on a host with a plain name, and an IPv6 address, are taken out; a stack's frame as Safari writes it isn't", () => {
        expect(scrub("dev@buildbox: Permission denied, then fe80::1c2:3ff:fe4:5 and 2001:db8:0:0:0:0:2:1 at 10:00:00")).toBe("<email>: Permission denied, then <address> and <address> at 10:00:00");
        expect(scrub("render@http://127.0.0.1:4100/assets/index.js:1:2")).toBe("render@http://127.0.0.1:4100/assets/index.js:1:2");
        // Shortened from the start; this machine's own stays.
        expect(scrub("connect ECONNREFUSED ::ffff:c000:201, not [::1]:4100 nor ::abcd, in std::fd")).toBe("connect ECONNREFUSED <address>, not [::1]:4100 nor <address>, in std::fd");
        // As Node says where a connection failed: the address, then its port, with nothing around them.
        expect(scrub("connect ECONNREFUSED ::abcd:18731, ::ffff:c000:201:18731 or ::1:4100")).toBe("connect ECONNREFUSED <address>:18731, <address>:18731 or ::1:4100");
    });

    test("a long run of hex digits is an id or what a window signs in with: taken out; a commit's short name isn't", () => {
        expect(scrub(`ws://box.test/ws?token=${"a1".repeat(32)} for machine ${"0f".repeat(16)} at 252a954c`)).toBe("ws://box.test/ws?token=<id> for machine <id> at 252a954c");
    });

    test("text is cut between two words, so an address isn't left half there and unrecognized", () => {
        const text = `${"word ".repeat(10)}203.0.113.7`;
        expect(whole(text, text.length - 2)).toBe("word ".repeat(10));
        expect(whole(text, text.length)).toBe(text);
    });

    test("a secret is taken out whole before anything is split or cut: one over two lines, one that holds the home folder", () => {
        const twoLines = "first-half-of-it\nsecond-half-of-it";
        const withHome = `${homedir()}/key-material-0123456789`;
        registerSecret(twoLines, "test-secret");
        registerSecret(withHome, "test-secret");
        try {
            const l = log();
            l.problems.record({ message: `it said ${twoLines} and ${withHome}` });
            const text = readFileSync(l.file, "utf8");
            for (const gone of ["first-half", "second-half", "key-material"]) expect(text).not.toContain(gone);
            expect(l.entries()[0]!.message).toBe("it said [REDACTED test-secret] and [REDACTED test-secret]");
        } finally {
            unregisterSecret(twoLines);
            unregisterSecret(withHome);
        }
    });

    test("a session is kept as its id's hash, named in the message or given", () => {
        const l = log();
        l.problems.record({ message: "session 20261203-142508-88645b: idle compaction: timed out" });
        l.problems.record({ message: "it stopped", session: "20261203-142508-88645b" });
        // Lines a server printed before it stopped may be about another session: not this problem's.
        l.problems.record({ message: "The server stopped (exit code 1)", stack: "[cavvy serve] session 20261203-142508-88645b: no title" });
        const [named, given, stopped] = l.entries();
        expect(stopped).toEqual({ t: named!.t, v: "1.2.3", source: "server", message: "The server stopped (exit code 1)", stack: "[cavvy serve] session <session>: no title" });
        expect(named).toMatchObject({ message: "session <session>: idle compaction: timed out", session: sessionHash("20261203-142508-88645b") });
        expect(given!.session).toBe(named!.session!);
        expect(readFileSync(l.file, "utf8")).not.toContain("88645b");
    });

    test("a message of several lines is what, then where; long ones are cut", () => {
        const l = log();
        l.problems.record({ message: "Render: RangeError: drawn wrong\nRangeError: drawn wrong\n    at draw" });
        expect(l.entries()[0]).toMatchObject({ message: "Render: RangeError: drawn wrong", stack: "    at draw" });
        l.clock.now += 1;
        l.problems.record({ message: "The server stopped\nerror: boom\n    at x" });
        l.problems.record({ message: "m".repeat(5000), stack: "s".repeat(20_000) });
        const [, first, long] = l.entries();
        expect(first).toMatchObject({ message: "The server stopped", stack: "error: boom\n    at x" });
        expect(long!.message.length).toBe(2001);
        expect(long!.stack!.length).toBe(8001);
    });

    test("something that isn't an error is still said", () => {
        expect(errorProblem("just words", "Unhandled rejection")).toEqual({ message: "Unhandled rejection: just words" });
        expect(errorProblem({ code: 7 })).toEqual({ message: '{"code":7}' });
        expect(errorProblem(undefined).message).toBe("undefined");
        // What can't be made into text at all: said so, never thrown from where a failure is being handled.
        expect(errorProblem(Object.create(null), "session.open")).toEqual({ message: "session.open: {}" });
        const circular: Record<string, unknown> = Object.create(null);
        circular.self = circular;
        expect(errorProblem(circular, "session.open")).toEqual({ message: "session.open: something that can't be described" });
    });
});

describe("what it costs when something keeps failing", () => {
    test("the same problem within a minute is counted, and written with its count when it next happens", () => {
        const l = log();
        for (let i = 0; i < 500; i++) l.problems.record({ message: "it failed", stack: "    at x" });
        expect(l.entries()).toHaveLength(1);
        l.clock.now += 61_000;
        l.problems.record({ message: "it failed", stack: "    at x" });
        expect(l.entries().map((e) => e.n)).toEqual([undefined, 500]);
        expect(groupProblems(l.entries())[0]!.count).toBe(501);
    });

    test("the same thing in two sessions is each session's own", () => {
        const l = log();
        for (const id of ["20261203-142508-88645b", "20261203-142509-aaaaaa", "20261203-142508-88645b"]) l.problems.record({ message: `session ${id}: no title` });
        l.problems.flush();
        expect(l.entries().map((e) => [e.message, e.session, e.n])).toEqual([
            ["session <session>: no title", sessionHash("20261203-142508-88645b"), undefined],
            ["session <session>: no title", sessionHash("20261203-142509-aaaaaa"), undefined],
            ["session <session>: no title", sessionHash("20261203-142508-88645b"), undefined],
        ]);
    });

    test("more different problems than are counted one by one still cost thirty lines a minute", () => {
        const l = log();
        for (let round = 0; round < 2; round++) for (let i = 0; i < 450; i++) l.problems.record({ message: `failure ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}` });
        expect(l.entries()).toHaveLength(30);
        l.clock.now += 61_000;
        l.problems.record({ message: "later" });
        expect(l.entries().slice(30).map((e) => e.message)).toEqual(["870 more problems weren't recorded: too many at once", "later"]);
    });

    test("what's only been counted is written when the process ends", () => {
        const l = log();
        for (let i = 0; i < 3; i++) l.problems.record({ message: "it failed" });
        l.problems.flush();
        l.problems.flush();
        expect(l.entries().map((e) => e.n)).toEqual([undefined, 2]);
    });

    test("a process writes thirty lines a minute at most, and says how many it left out", () => {
        const l = log();
        for (let i = 0; i < 100; i++) l.problems.record({ message: `failure number ${i}` });
        expect(l.entries()).toHaveLength(30);
        l.clock.now += 61_000;
        l.problems.record({ message: "later" });
        const after = l.entries().slice(30);
        expect(after.map((e) => e.message)).toEqual(["70 more problems weren't recorded: too many at once", "later"]);
    });

    test("the log stays under its size: the older half is one file back, and the one before that is gone", () => {
        const l = log({ maxBytes: 4000 });
        for (let i = 0; i < 200; i++) {
            l.clock.now += 61_000;
            l.problems.record({ message: `failure number ${i}`, stack: "x".repeat(200) });
        }
        const older = l.file.replace(/\.jsonl$/, ".1.jsonl");
        expect(statSync(l.file).size).toBeLessThanOrEqual(4000);
        expect(statSync(older).size).toBeLessThanOrEqual(4000);
        const kept = l.entries().map((e) => e.message);
        expect(kept.at(-1)).toBe("failure number 199");
        expect(kept).not.toContain("failure number 0");
        // In order, across the two files.
        expect(kept).toEqual([...kept].sort((a, b) => Number(a.split(" ")[2]) - Number(b.split(" ")[2])));
    });

    test("a log that can't be written fails nothing", () => {
        const dir = tempDir("cavvy-problems-");
        writeFileSync(join(dir, "in-the-way"), "");
        const problems = new ProblemLog({ file: () => join(dir, "in-the-way", "problems.jsonl"), source: "server", version: "1" });
        expect(() => problems.record({ message: "it failed" })).not.toThrow();
        expect(() => problems.flush()).not.toThrow();
    });

    test("with nowhere to write yet, a few wait until there is", () => {
        const dir = tempDir("cavvy-problems-");
        let ready = false;
        const problems = new ProblemLog({ file: () => (ready ? problemsFile(dir) : undefined), source: "main", version: "1" });
        for (let i = 0; i < 25; i++) problems.record({ message: `early ${i}` });
        expect(readProblems(dir)).toEqual([]);
        ready = true;
        problems.record({ message: "now" });
        expect(readProblems(dir).map((e) => e.message)).toEqual([...Array.from({ length: 20 }, (_, i) => `early ${i}`), "now"]);
    });

    test("what waited is written as soon as there's somewhere, without another problem to carry it; with nothing waiting, no file is made", () => {
        const dir = tempDir("cavvy-problems-");
        let ready = false;
        const problems = new ProblemLog({ file: () => (ready ? problemsFile(dir) : undefined), source: "main", version: "1" });
        ready = true;
        problems.flush();
        expect(existsSync(problemsFile(dir))).toBe(false);
        ready = false;
        problems.record({ message: "early" });
        problems.flush();
        ready = true;
        problems.drain();
        problems.drain();
        expect(readProblems(dir).map((e) => e.message)).toEqual(["early"]);
        // Writing what waited isn't the moment to write what's being counted: that's when it next happens, or at the end.
        problems.record({ message: "early" });
        problems.drain();
        expect(readProblems(dir)).toHaveLength(1);
        problems.flush();
        expect(readProblems(dir).map((e) => e.n)).toEqual([undefined, undefined]);
    });

    test("a full file that can't be moved aside isn't grown past its size, and fails nothing", () => {
        const l = log({ maxBytes: 200 });
        // Something's in the way of the older file: here, a folder that isn't empty.
        mkdirSync(join(l.dir, "problems.1.jsonl", "in-the-way"), { recursive: true });
        for (let i = 0; i < 40; i++) l.problems.record({ message: `failure number ${i}` });
        expect(statSync(l.file).size).toBeLessThanOrEqual(200);
        expect(parseProblems(readFileSync(l.file, "utf8"))[0]!.message).toBe("failure number 0");
    });
});

describe("reading it", () => {
    const at = (minute: number) => new Date(Date.parse("2026-12-03T10:00:00Z") + minute * 60_000).toISOString();
    const entries: ProblemEntry[] = [
        { t: at(0), v: "1.0.0", build: "aaaaaaaaaaaa", source: "server", message: "session.open: TypeError: no such thing", stack: "    at old", session: "111111111111" },
        { t: at(1), v: "1.0.0", source: "window", level: "warning", message: "Slow frame" },
        { t: at(2), v: "1.0.0", source: "main", message: "The server stopped (exit code 1)", stack: Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n") },
        { t: at(3), v: "1.0.1", build: "bbbbbbbbbbbb", source: "server", message: "session.open: TypeError: no such thing", stack: "    at new", session: "222222222222", n: 4 },
        { t: at(4), v: "1.0.1", source: "server", message: "session <session>: no title (try 1 of 3): timed out after 30000 ms" },
        { t: at(5), v: "1.0.1", source: "server", message: "session <session>: no title (try 2 of 3): timed out after 30001 ms" },
    ];

    test("the same problem once, with how often, when, in which versions and sessions; the latest first", () => {
        const groups = groupProblems(entries);
        expect(groups.map((g) => [g.count, g.source, g.message])).toEqual([
            // Numbers aside, it's the same thing: said as it was last.
            [2, "server", "session <session>: no title (try 2 of 3): timed out after 30001 ms"],
            [5, "server", "session.open: TypeError: no such thing"],
            [1, "main", "The server stopped (exit code 1)"],
            [1, "window", "Slow frame"],
        ]);
        expect(groups[1]).toMatchObject({ first: at(0), last: at(3), stack: "    at new", versions: ["1.0.1 bbbbbbbbbbbb", "1.0.0 aaaaaaaaaaaa"], sessions: ["111111111111", "222222222222"] });
        expect(groups[3]!.level).toBe("warning");
    });

    test("as text: a count, where from, what; when and which version; the start of where", () => {
        const two = (n: number) => String(n).padStart(2, "0");
        const local = (iso: string) => {
            const d = new Date(iso);
            return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
        };
        const lines = formatProblems(groupProblems(entries)).split("\n");
        expect(lines[0]).toBe("9 problems of 4 kinds, newest first.");
        expect(lines.slice(1, 4)).toEqual(["", "2×  server  session <session>: no title (try 2 of 3): timed out after 30001 ms", `    last ${local(at(5))} · first ${local(at(4))} · 1.0.1`]);
        expect(lines).toContain("5×  server  session.open: TypeError: no such thing");
        expect(lines).toContain(`    last ${local(at(3))} · first ${local(at(0))} · 1.0.1 bbbbbbbbbbbb, 1.0.0 aaaaaaaaaaaa`);
        expect(lines).toContain("        at new");
        expect(lines).toContain("1×  window warning  Slow frame");
        // A long one shows where it starts.
        expect(lines).toContain("        line 7");
        expect(lines).not.toContain("        line 8");
        expect(lines).toContain("        … 4 more lines");
        expect(formatProblems([])).toBe("No problems recorded.");
        expect(formatProblems(groupProblems(entries.slice(0, 1))).split("\n")[0]).toBe("1 problem, newest first.");
    });

    test("lines that aren't entries are skipped, and nothing in one can draw on the terminal", () => {
        const text = [
            "not json",
            JSON.stringify({ t: "never", source: "server", message: "no time" }),
            JSON.stringify({ t: at(0), source: "elsewhere", message: "nobody's" }),
            JSON.stringify({ t: at(0), source: "host", message: 7 }),
            JSON.stringify({ t: at(0), v: "1", source: "host", message: "red \u001b[31malert\u001b[0m\u202e", stack: "at \u001b[2Jx", n: -3, level: "loud" }),
            '{"t":"cut sho',
        ].join("\n");
        const read = parseProblems(text);
        expect(read).toEqual([{ t: at(0), v: "1", source: "host", message: "red \u001b[31malert\u001b[0m\u202e", stack: "at \u001b[2Jx" }]);
        const shown = formatProblems(groupProblems(read));
        expect(shown).not.toMatch(/[\u001b\u202e]/);
        expect(shown).toContain("red  [31malert [0m");
    });
});

describe("where problems come from", () => {
    /** The fixture's process, with a home of its own. */
    async function run(source: "server" | "host", what: "reject" | "throw") {
        const home = tempDir("cavvy-problems-home-");
        const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "fixtures", "problems-process.ts"), source, what], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, CAVVY_HOME: home, CAVVY_BUILD: "testbuild-1" } as Record<string, string> });
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { home, out, err, code, entries: readProblems(join(home, "logs")) };
    }

    test("the server: a promise nobody waited for, still said in its log too", async () => {
        const r = await run("server", "reject");
        expect(r.code).toBe(0);
        expect(r.entries).toHaveLength(1);
        expect(r.entries[0]).toMatchObject({ v: "1.0.0", build: "testbuild-1", source: "server", message: "Unhandled rejection: Error: couldn't read ~/work/notes.txt with [REDACTED anthropic-key]" });
        expect(r.entries[0]!.stack).toContain("problems-process.ts");
        expect(readFileSync(problemsFile(join(r.home, "logs")), "utf8")).not.toContain("alice");
        expect(JSON.parse(r.out)[0]).toStartWith("internal error: Error: couldn't read");
    }, 30_000);

    test("the server: an exception nothing caught is kept, and the process still dies of it", async () => {
        const r = await run("server", "throw");
        expect(r.code).toBe(1);
        expect(r.err).toContain("thrown by a timer");
        expect(r.entries.map((e) => [e.source, e.message])).toEqual([["server", "Uncaught exception: TypeError: thrown by a timer"]]);
    }, 30_000);

    test("a server's host keeps its own, as the host's", async () => {
        const r = await run("host", "reject");
        expect(r.entries.map((e) => e.source)).toEqual(["host"]);
    }, 30_000);

    test("the server: a request that failed by its own fault, a failure nobody is shown, and what a browser's page reports", async () => {
        const told: Problem[] = [];
        const logs: string[] = [];
        const TOKEN = "test-token-problems-0123456789";
        const srv = await startServer({ token: TOKEN, log: (m) => logs.push(m), problem: (p) => told.push(p) });
        try {
            const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { protocols: ["cavvy.v1", `auth.${TOKEN}`] } as any);
            const replies = new Map<number, (m: any) => void>();
            ws.onmessage = (m) => {
                const msg = JSON.parse(String(m.data));
                if ("id" in msg) replies.get(msg.id)?.(msg);
            };
            await new Promise((r) => (ws.onopen = r));
            let next = 1;
            const call = (method: string, params: unknown) =>
                new Promise<any>((resolve) => {
                    const id = next++;
                    replies.set(id, resolve);
                    ws.send(JSON.stringify({ id, method, params }));
                });

            // What it means to say to the window isn't a problem of its own.
            expect((await call("no.such.method", {})).error.code).toBe("unknown_method");
            expect(told).toEqual([]);

            expect(await call("problem.report", { message: "Uncaught: TypeError: x is not a function", stack: "    at click (app.js:1:2)" })).toMatchObject({ result: null });
            expect(told).toEqual([{ source: "window", message: "Uncaught: TypeError: x is not a function", stack: "    at click (app.js:1:2)" }]);
            // About a session: given beside what's said, whatever its id looks like.
            await call("problem.report", { message: "Sidebar: the row says idle while its session says running", session: "imported_session-7" });
            expect(told[1]).toEqual({ source: "window", message: "Sidebar: the row says idle while its session says running", session: "imported_session-7" });
            // Longer than is kept: what's secret is taken out before it's cut, so one of several words isn't left half there.
            const phrase = "correct horse battery staple";
            registerSecret(phrase, "test-secret");
            try {
                await call("problem.report", { message: `${"x".repeat(15_985)} ${phrase}`, stack: `${"y".repeat(15_985)} ${phrase}` });
                expect(told[2]!.message).toBe(`${"x".repeat(15_985)} [REDACTED `);
                expect(told[2]!.stack).toBe(`${"y".repeat(15_985)} [REDACTED `);
            } finally {
                unregisterSecret(phrase);
            }
            expect((await call("problem.report", { stack: "no message" })).error.message).toBe("message must be a string");

            told.length = 0;
            srv.engine.failed("session 20261203-142508-88645b: idle compaction: it broke", new Error("it broke"));
            expect(told).toHaveLength(1);
            expect(told[0]!.message).toBe("session 20261203-142508-88645b: idle compaction: it broke");
            expect(told[0]!.stack).toMatch(/^\s+at /);
            expect(logs).toContain("session 20261203-142508-88645b: idle compaction: it broke");

            told.length = 0;
            const handle = srv.engine.handle;
            srv.engine.handle = async () => {
                throw new TypeError("undefined is not an object");
            };
            const reply = await call("app.update.get", {});
            srv.engine.handle = handle;
            expect(reply.error.message).toBe("undefined is not an object");
            expect(told).toHaveLength(1);
            expect(told[0]!.message).toBe("app.update.get: TypeError: undefined is not an object");
            expect(told[0]!.stack).toMatch(/^\s+at /);
            ws.close();
        } finally {
            await srv.stop();
        }
    }, 30_000);

    /** The window's code, with the page stood in for (test/fixtures/gui-problems.ts). */
    async function page(mode: "bridge" | "browser") {
        const proc = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", join(import.meta.dir, "fixtures", "gui-problems.ts"), mode], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        expect({ code, err }).toEqual({ code: 0, err: "" });
        return JSON.parse(out) as { told: any[]; printed: string[] };
    }

    test("the window, in the desktop app: what nothing caught and what a part couldn't draw are told to the app", async () => {
        const { told, printed } = await page("bridge");
        expect(told[0]).toBe("watched");
        // What, then where it was thrown on the lines after.
        const problems = told.slice(1).map((t) => String(t.app.message).split("\n"));
        expect(problems.map((p) => p[0])).toEqual(["Uncaught: TypeError: no such thing in ~/work/app.ts", "Unhandled rejection: Error: refused with [REDACTED anthropic-key]", "Unhandled rejection: just words", "Render: RangeError: drawn wrong", "Render: too long to keep"]);
        expect(problems[0]!.slice(1).join("\n")).toMatch(/^TypeError: no such thing in ~\/work\/app\.ts\n\s+at /);
        expect(JSON.stringify(told)).not.toContain("alice");
        // The app keeps it: the console isn't told a second time.
        expect(printed).toEqual([]);
    }, 30_000);

    test("the window, in a browser: told to the server, once there's one to tell, and to the console without the error itself", async () => {
        const { told, printed } = await page("browser");
        // The first try found the connection down: it waited, and went with the rest once it was up again.
        expect(told[0]).toBe("refused");
        expect(told.slice(1).map((t) => String(t.server.message).split("\n")[0]).sort()).toEqual(["Render: RangeError: drawn wrong", "Render: too long to keep", "Uncaught: TypeError: no such thing in ~/work/app.ts", "Unhandled rejection: Error: refused with [REDACTED anthropic-key]", "Unhandled rejection: just words"]);
        expect(printed).toHaveLength(5);
        expect(printed[0]).toStartWith("Uncaught: TypeError: no such thing in ~/work/app.ts\n");
        expect(printed.join("\n")).not.toContain("alice");
    }, 30_000);
});

describe("what the window shows that isn't so", () => {
    test("a sidebar row left behind by its session is kept once it's lasted, with what each hop says; one that catches up isn't", async () => {
        const proc = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", join(import.meta.dir, "fixtures", "gui-row-check.ts")], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        expect({ code, out, err: code ? err : "" }).toEqual({ code: 0, out: "ok", err: "" });
    }, 30_000);
});

describe("the desktop app's own process", () => {
    test("its failures, the window's, and the console's word only where the page hasn't told it itself", async () => {
        const home = join(tempDir("cavvy-problems-app-"), "home");
        const was = process.env.CAVVY_HOME;
        process.env.CAVVY_HOME = home;
        const printed: string[] = [];
        const error = console.error;
        console.error = (...a: unknown[]) => void printed.push(a.join(" "));
        // What the window signs in with: redacted everywhere in this process once the app knows it, so let go of after.
        const token = "f".repeat(64);
        try {
            const app = await import("../desktop-electron/src/problems");
            const logs = join(home, "logs");
            // Cavvy's folder is the server's to make (it moves an older install's there first): until it's there, nothing is written.
            app.problem("the server keeps stopping; not restarting it again");
            expect(existsSync(home)).toBe(false);
            mkdirSync(home);
            // The server is up: what waited is written, and from here on which build this is and what the window signs in with are known.
            app.problemsReady(token, "abc123def456");
            expect(readProblems(logs).map((e) => e.message)).toEqual(["the server keeps stopping; not restarting it again"]);
            app.problemsReady(token, "not a build!");
            app.record({ message: "The server stopped (SIGKILL)", stack: "[cavvy serve] listening on http://127.0.0.1:4100" });
            app.problem("couldn't freeze a tab", new Error(`no target for /Users/alice/x with ${KEY}`));
            app.windowProblem({ message: "Render: RangeError: drawn wrong\nRangeError: drawn wrong\n    at draw (cavvy://app/assets/index.js:1:2)" });
            app.windowProblem({ stack: "no message" });
            app.windowProblem(null);
            app.windowProblem({ message: "Sidebar: the row says idle while its session says running", session: "imported_session-7" });
            // The page loaded and said it tells the app itself of what nothing caught.
            app.consoleProblem("error", "Uncaught TypeError: x is not a function", true);
            // It hasn't (its code never ran): the console's line is all there is.
            app.consoleProblem("error", "Uncaught SyntaxError: Unexpected token", false);
            app.consoleProblem("error", `Refused to load the script 'https://example.com/x.js?auth=${token}'`, true);
            app.consoleProblem("warning", "A slow thing happened", true);
            app.consoleProblem("error", "ResizeObserver loop completed with undelivered notifications.", false);
            const entries = readProblems(logs);
            expect(entries.map((e) => [e.source, e.level, e.message])).toEqual([
                ["main", undefined, "the server keeps stopping; not restarting it again"],
                ["main", undefined, "The server stopped (SIGKILL)"],
                ["main", undefined, "couldn't freeze a tab: Error: no target for ~/x with [REDACTED anthropic-key]"],
                ["window", undefined, "Render: RangeError: drawn wrong"],
                ["window", undefined, "Sidebar: the row says idle while its session says running"],
                ["window", undefined, "Uncaught SyntaxError: Unexpected token"],
                ["window", undefined, "Refused to load the script 'https://example.com/x.js?auth=[REDACTED gui-token]'"],
                ["window", "warning", "A slow thing happened"],
            ]);
            // The version is the app's to say as it starts (watchProblems, which also listens to the process: not here).
            expect(entries.map((e) => [e.v, e.build])).toEqual([["?", undefined], ...Array.from({ length: 7 }, () => ["?", "abc123def456"])]);
            expect(entries[4]!.session).toBe(sessionHash("imported_session-7"));
            expect(entries[1]!.stack).toBe("[cavvy serve] listening on http://127.0.0.1:4100");
            expect(entries[2]!.stack).toMatch(/^\s+at /);
            // The page says what and where in one: the error's own line isn't kept twice.
            expect(entries[3]!.stack).toBe("    at draw (cavvy://app/assets/index.js:1:2)");
            // Its own are still printed, as they were.
            expect(printed.filter((l) => l.startsWith("[cavvy] "))).toHaveLength(2);
            expect(printed[0]).toBe("[cavvy] the server keeps stopping; not restarting it again");
        } finally {
            unregisterSecret(token);
            console.error = error;
            if (was === undefined) delete process.env.CAVVY_HOME;
            else process.env.CAVVY_HOME = was;
        }
    });
});

describe("cavvy problems", () => {
    async function cavvy(home: string, ...args: string[]) {
        const proc = Bun.spawn([process.execPath, "--no-env-file", `--config=${join(REPO, "bunfig.toml")}`, join(REPO, "src", "index.ts"), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, CAVVY_HOME: home } as Record<string, string> });
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { code, out, err };
    }

    test("with nothing recorded it says so; then the problems, grouped; as JSON; one session's; and a server's host prints its lines", async () => {
        const home = tempDir("cavvy-problems-cli-");
        expect(await cavvy(home, "problems")).toEqual({ code: 0, out: "No problems recorded.\n", err: "" });

        const clock = { now: Date.parse("2026-12-03T10:00:00Z") };
        const problems = new ProblemLog({ file: () => problemsFile(join(home, "logs")), source: "server", version: "1.0.0", now: () => clock.now });
        problems.record({ message: "session.open: TypeError: no such thing", stack: "    at open (src/server/engine.ts:1:2)", session: "20261203-142508-88645b" });
        clock.now += 120_000;
        problems.record({ message: "session.open: TypeError: no such thing", stack: "    at open (src/server/engine.ts:1:2)" });
        problems.record({ source: "window", message: "Render: RangeError: drawn wrong" });

        const text = await cavvy(home, "problems");
        expect(text.code).toBe(0);
        const lines = text.out.split("\n");
        expect(lines[0]).toBe("3 problems of 2 kinds, newest first.");
        expect(lines).toContain("2×  server  session.open: TypeError: no such thing");
        expect(lines).toContain("1×  window  Render: RangeError: drawn wrong");
        expect(lines).toContain("        at open (src/server/engine.ts:1:2)");

        const json = JSON.parse((await cavvy(home, "problems", "--json")).out);
        expect(json.map((g: any) => [g.count, g.source, g.message])).toEqual(expect.arrayContaining([[2, "server", "session.open: TypeError: no such thing"], [1, "window", "Render: RangeError: drawn wrong"]]));

        const one = JSON.parse((await cavvy(home, "problems", "--json", "--session", "20261203-142508-88645b")).out);
        expect(one.map((g: any) => g.count)).toEqual([1]);
        expect(await cavvy(home, "problems", "--session", "20200101-000000-000000")).toMatchObject({ out: "No problems recorded.\n" });

        // What `cavvy problems --server <name>` asks a server's Cavvy for.
        const host = await cavvy(home, "host", "problems");
        expect(host.code).toBe(0);
        expect(parseProblems(host.out).map((e) => e.message)).toEqual(["session.open: TypeError: no such thing", "session.open: TypeError: no such thing", "Render: RangeError: drawn wrong"]);

        const help = await cavvy(home, "problems", "--help");
        expect(help.code).toBe(0);
        expect(help.out).toContain("cavvy problems");
        expect(await cavvy(home, "problems", "--nope")).toMatchObject({ code: 1, out: "" });
        expect(await cavvy(home, "problems", "--server")).toMatchObject({ code: 1, out: "", err: "cavvy: --server needs a value\n" });
        expect(await cavvy(home, "problems", "--server", "nope")).toMatchObject({ code: 1, out: "", err: "No server named nope. Add one with: cavvy servers add <name> <user@host>\n" });
    }, 60_000);
});
