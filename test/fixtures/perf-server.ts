// A turn in a real server on the mock model, in a process of its own: every git it starts goes through a stand-in on
// PATH, and that shouldn't reach any other test.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolate, tempDir } from "../helpers/isolate";
import { withinBudget } from "../helpers/perf-budget";

const iso = isolate();

// Every git the server starts goes through this, which writes down that it ran.
const shim = tempDir("cavvy-perf-shim-");
const gitLog = join(shim, "log");
const realGit = Bun.which("git")!;
writeFileSync(join(shim, "git"), `#!/bin/sh\necho "$*" >> "${gitLog}"\nexec "${realGit}" "$@"\n`);
chmodSync(join(shim, "git"), 0o755);
// Without ripgrep the Grep tool lists the files to search with git (search-tools.ts), one git more than CI and the
// budgets count. Where the machine has none, a stand-in that finds nothing: the mock model doesn't read what it found.
if (!Bun.which("rg")) {
    writeFileSync(join(shim, "rg"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(shim, "rg"), 0o755);
}
process.env.PATH = `${shim}:${process.env.PATH}`;
const gitRuns = () => (existsSync(gitLog) ? readFileSync(gitLog, "utf8").split("\n").filter(Boolean) : []);
const gitSpawns = () => gitRuns().length;
const budgets = JSON.parse(readFileSync(join(import.meta.dir, "../perf-budgets.json"), "utf8")) as Record<string, number>;
/** Over budget, which gits ran is said too: the count alone doesn't say which one was new. */
function gitsWithin(name: string, since: number) {
    const ran = gitRuns().slice(since);
    if (ran.length > budgets[name]!) {
        console.error(`${name}: ${ran.length} gits ran\n${ran.map((r) => `  git ${r}`).join("\n")}`);
        // Before that Bun the folder's watch isn't relied on (folder-watch.ts), so every capture lists the folder with git.
        if (!watchTrusted()) console.error(`This is Bun ${Bun.version}: the budgets are for Bun ${WATCH_FROM_BUN} or later, which CI and the app run.`);
    }
    withinBudget(name, ran.length);
}

const { startServer } = await import("../../src/server/server");
const { watchTrusted, WATCH_FROM_BUN } = await import("../../src/agent/folder-watch");
const { startMockLlm, STREAM_DEMO } = await import("../../scripts/mock-llm");
const { createDemoProject } = await import("../../scripts/demo-project");

const TOKEN = "perf-token-0123456789";
const mock = startMockLlm({ delayMs: 1 });
mkdirSync(iso.home, { recursive: true });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));

let srv: Awaited<ReturnType<typeof startServer>>;
let ws: WebSocket;
let bytes = 0, streamed = 0;
const statusOf = new Map<string, string>();
const replies = new Map<number, (v: any) => void>();
let seq = 0;
const call = (method: string, params: unknown) => new Promise<any>((r) => { const id = ++seq; replies.set(id, r); ws.send(JSON.stringify({ id, method, params })); });

beforeAll(async () => {
    srv = await startServer({ token: TOKEN });
    ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { protocols: ["cavvy.v1", `auth.${TOKEN}`] } as any);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    ws.onmessage = (m) => {
        const text = String(m.data);
        const msg = JSON.parse(text);
        if (msg.id) { replies.get(msg.id)?.(msg); replies.delete(msg.id); return; }
        // What the server sends on its own, not its answers to this test's asking how the turn is going.
        bytes += text.length;
        const ev = msg.event;
        if (ev?.type === "session.ops") for (const op of ev.ops) {
            if (op.op === "append") streamed += String(op.text ?? "").length;
            if (op.op === "state" && op.patch?.status) statusOf.set(ev.sessionId, op.patch.status);
        }
    };
});

afterAll(async () => {
    ws.close();
    await srv.stop();
    mock.stop();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function turn(cwd: string, prompt: string, into?: string) {
    const id = into ?? (await call("session.create", { cwd })).result.state.id as string;
    await call("session.open", { id });
    await call("session.send", { id, text: prompt });
    for (let i = 0; i < 1200; i++) {
        const s = ((await call("sessions.list", { limit: 50 })).result as { id: string; status: string }[]).find((x) => x.id === id);
        if (s && s.status !== "running" && s.status !== "waiting" && i > 2) return id;
        if (s?.status === "waiting") {
            const asks = (await call("session.open", { id })).result?.state?.interactions ?? [];
            for (const ask of asks) if (ask.kind === "permission") await call("session.respond", { id, interactionId: ask.id, response: { kind: "permission", choice: ["always", "session", "yes"].find((c) => ask.options.some((o: { id: string }) => o.id === c)) } });
        }
        await sleep(50);
    }
    throw new Error("the turn didn't finish");
}

test("a reply costs its size on the socket, and not much more", async () => {
    const cwd = createDemoProject(tempDir("cavvy-perf-wire-"), { git: false });
    bytes = streamed = 0;
    await turn(cwd, "perfstream text 2 2000");
    expect(streamed).toBeGreaterThan(STREAM_DEMO.length);
    // Chunks race the server's flush, and a busy machine puts more into each message: fewer bytes, with no change here.
    withinBudget("wireBytesPerCharacter", Math.round((bytes / streamed) * 100) / 100, { room: true });
}, 60_000);

test("a turn that changes nothing starts fewer gits: the tree it has is still the tree", async () => {
    const cwd = createDemoProject(tempDir("cavvy-perf-still-"), { git: true });
    const id = await turn(cwd, "hello");
    await sleep(1000);
    const before = gitSpawns();
    await turn(cwd, "hello", id);
    await sleep(1000);
    gitsWithin("gitSpawnsUnchangedTurn", before);
}, 120_000);

test("a turn starts few gits, and an idle session none", async () => {
    const cwd = createDemoProject(tempDir("cavvy-perf-git-"), { git: true });
    // A repository changed in the moment the turn's worktree listing starts isn't trusted to stay as listed, and is
    // listed again (turn-places.ts WorktreeList): one created just now is, on a fast machine. A turn begins in one
    // that's settled.
    await sleep(200);
    const before = gitSpawns();
    await turn(cwd, "sso");
    await sleep(1000);
    gitsWithin("gitSpawnsPerTurn", before);
    const settled = gitSpawns();
    await sleep(5000);
    gitsWithin("gitSpawnsIdle", settled);
}, 120_000);

