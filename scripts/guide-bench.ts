// Writes a review guide for a real pull request with a real model and says what it took (docs/pull-requests.md,
// "Review guide: model, cost, time"). GitHub is read with read-only gh calls; the model is Claude Code, run as Cavvy
// runs it for a one-off (no tools, settings, MCP servers or session file), with its usage read from its result.
//
//   bun scripts/guide-bench.ts --repo cli/cli --pr 15065 [--model sonnet] [--out /tmp/guides] [--partial]
//
// --partial asks Claude Code for its words as they come (--include-partial-messages), which Cavvy's one-off doesn't.
// Runs in the HOME it's given: use a test HOME whose Claude Code is signed in (AGENTS.md).

import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { GuideHost } from "../src/github/guide-contract";
import type { GhGuideState, GhPrCommit, GhPrDetail, GhPrFile, GitHubApi } from "../src/github/types";
import type { DiffHunk } from "../src/server/protocol";
import { githubGuideRpc } from "../src/server/github-guide";

const arg = (name: string, d?: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : d;
};
const repo = arg("repo")!;
const number = Number(arg("pr"));
const model = arg("model", "sonnet")!;
const out = arg("out", join(tmpdir(), "guide-bench"))!;
const partial = process.argv.includes("--partial");
if (!repo || !number) throw new Error("--repo owner/name --pr N");

async function gh(args: string[]): Promise<string> {
    const p = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
    const [o, e, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code) throw new Error(`gh ${args.join(" ")}: ${e}`);
    return o;
}

/** A unified diff (GitHub's) as GhPrFile[]. */
export function parseUnified(text: string): GhPrFile[] {
    const files: GhPrFile[] = [];
    let f: GhPrFile | undefined;
    let h: DiffHunk | undefined;
    let a = 0;
    let b = 0;
    for (const line of text.split("\n")) {
        if (line.startsWith("diff --git ")) {
            const m = / b\/(.*)$/.exec(line);
            f = { path: m?.[1] ?? "", status: "modified", change: "modified", added: 0, removed: 0, hunks: [], viewed: "unviewed" };
            files.push(f);
            h = undefined;
            continue;
        }
        if (!f) continue;
        if (!h) {
            if (line.startsWith("new file mode")) (f.status = "added"), (f.change = "added");
            else if (line.startsWith("deleted file mode")) (f.status = "deleted"), (f.change = "deleted");
            else if (line.startsWith("rename from ")) (f.from = line.slice(12)), (f.change = "renamed");
            else if (line.startsWith("Binary files")) f.note = "Binary file";
        }
        const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (hm) {
            h = { oldStart: +hm[1]!, oldLines: hm[2] === undefined ? 1 : +hm[2], newStart: +hm[3]!, newLines: hm[4] === undefined ? 1 : +hm[4], lines: [] };
            a = h.oldStart;
            b = h.newStart;
            f.hunks.push(h);
            continue;
        }
        if (!h) continue;
        if (line.startsWith("+")) (h.lines.push({ t: "add", text: line.slice(1), b: b++ }), f.added++);
        else if (line.startsWith("-")) (h.lines.push({ t: "del", text: line.slice(1), a: a++ }), f.removed++);
        else if (line.startsWith(" ")) h.lines.push({ t: "ctx", text: line.slice(1), a: a++, b: b++ });
    }
    return files;
}

const t0 = Date.now();
const raw = JSON.parse(await gh(["api", `repos/${repo}/pulls/${number}`]));
const [diffText, commitsRaw, compare] = await Promise.all([
    gh(["api", `repos/${repo}/pulls/${number}`, "-H", "Accept: application/vnd.github.v3.diff"]),
    gh(["api", `repos/${repo}/pulls/${number}/commits?per_page=100`]),
    gh(["api", `repos/${repo}/compare/${raw.base.sha}...${raw.head.sha}`, "--jq", ".merge_base_commit.sha"]),
]);
const files = parseUnified(diffText);
const commits: GhPrCommit[] = JSON.parse(commitsRaw).map((c: any) => ({ sha: c.sha, subject: String(c.commit.message).split("\n")[0], author: c.author?.login ?? "", at: 0 }));
const pr = {
    repo,
    number,
    title: raw.title,
    body: raw.body ?? "",
    author: raw.user.login,
    head: { ref: raw.head.ref, sha: raw.head.sha, fork: false },
    base: { ref: raw.base.ref, sha: raw.base.sha },
    state: "merged",
} as unknown as GhPrDetail;
console.error(`read ${repo}#${number} from GitHub: ${files.length} files, ${(Date.now() - t0) / 1000}s`);

const api = {
    pr: async () => pr,
    prCommits: async () => commits,
    prDiff: async () => ({ repo, number, head: raw.head.sha, base: compare.trim(), range: { kind: "all" }, source: "github", files, added: 0, removed: 0 }),
} as unknown as GitHubApi;

const metrics: Record<string, unknown> = { repo, number, files: files.length, model };
let firstText: number | undefined;
let started = 0;

const host: GuideHost = {
    api,
    dir: join(out, "store"),
    log: (m) => console.error(m),
    emit: (e) => onState(e.state),
    model: async () => ({ ref: `claude-code:${model}`, name: `Claude Code (${model})` }),
    async complete(_cwd, req) {
        started = Date.now();
        metrics.promptChars = req.prompt.length + req.system.length;
        const dump = join(out, `${repo.replace("/", "_")}-${number}.prompt.txt`);
        rmSync(dump, { force: true });
        writeFileSync(dump, `${req.system}\n\n----\n\n${req.prompt}`, { mode: 0o600 });
        const env = { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } as Record<string, string | undefined>;
        for (const k of Object.keys(env)) if (/^CLAUDE_CODE_(ENTRYPOINT|SESSION|MESSAGING|CHILD|EXECPATH)|^CLAUDECODE$|^CLAUDE_PID$|^CLAUDE_EFFORT$/.test(k)) delete env[k];
        const args = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--tools", "", "--disable-slash-commands", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--system-prompt", req.system, "--model", model, ...(partial ? ["--include-partial-messages"] : [])];
        const p = Bun.spawn(["claude", ...args], { cwd: out, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        req.signal.addEventListener("abort", () => p.kill(), { once: true });
        p.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: req.prompt }] }, parent_tool_use_id: null, session_id: "" }) + "\n");
        p.stdin.end();
        let buf = "";
        let deltas = 0;
        const decoder = new TextDecoder();
        for await (const chunk of p.stdout as unknown as AsyncIterable<Uint8Array>) {
            buf += decoder.decode(chunk, { stream: true });
            let nl: number;
            while ((nl = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                if (!line.trim()) continue;
                const m = JSON.parse(line);
                if (m.type === "stream_event" && m.event?.type === "content_block_delta" && m.event.delta?.type === "text_delta") {
                    deltas++;
                    firstText ??= Date.now();
                    req.onText?.(m.event.delta.text);
                }
                if (m.type === "assistant") firstText ??= Date.now();
                if (m.type === "result") {
                    metrics.deltas = deltas;
                    metrics.firstTextS = firstText ? (firstText - started) / 1000 : undefined;
                    metrics.modelS = (Date.now() - started) / 1000;
                    metrics.usage = m.usage;
                    metrics.costUsd = m.total_cost_usd;
                    metrics.durationApiS = m.duration_api_ms / 1000;
                    if (m.is_error) throw new Error(String(m.result));
                    const u = m.usage ?? {};
                    return {
                        text: String(m.result ?? ""),
                        model: model,
                        cost: m.total_cost_usd,
                        tokens: { input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0 },
                    };
                }
            }
        }
        throw new Error(`claude exited: ${await new Response(p.stderr).text()}`);
    },
};

mkdirSync(out, { recursive: true });
let finish: (s: GhGuideState) => void = () => {};
const finished = new Promise<GhGuideState>((r) => (finish = r));
let firstStop: number | undefined;
function onState(s: GhGuideState) {
    if (s.status === "writing" && s.partial?.length) firstStop ??= Date.now();
    if (s.status === "ready" || s.status === "failed") finish(s);
}
const rpc = githubGuideRpc(host);
const w0 = Date.now();
await rpc.write({ cwd: out, repo, number, head: raw.head.sha });
const s = await finished;
metrics.totalS = (Date.now() - w0) / 1000;
metrics.firstStopS = firstStop ? (firstStop - started) / 1000 : undefined;
metrics.status = s.status;
metrics.error = s.error;
const g = s.guide;
if (g) {
    metrics.stops = g.stops.length;
    metrics.rest = g.rest.length;
    metrics.unread = g.unread;
}
writeFileSync(join(out, `${repo.replace("/", "_")}-${number}-${model}.json`), JSON.stringify({ metrics, state: s }, null, 2));
console.log(JSON.stringify(metrics, null, 2));
if (g) {
    console.log(`\nOVERVIEW: ${g.overview}\n`);
    for (const st of g.stops) console.log(`${st.id}. ${st.title}\n   ${st.why}\n   ${st.spots.map((p) => `${p.path}${p.start ? `:${p.side === "old" ? "old " : ""}${p.start}-${p.end}` : ""}`).join(", ")}`);
    console.log(`\nEVERYTHING ELSE (${g.rest.length})${g.unread ? `, not read: ${g.unread}` : ""}: ${g.rest.slice(0, 15).join(", ")}${g.rest.length > 15 ? " …" : ""}`);
}
