// A stand-in for Antigravity's CLI over ACP (`agy acp`), for what it does with a plan: test/fixtures/protocol/
// agy-1.5.17-acp-plan.jsonl. For test/acp-plan.test.ts. FAKE_LOG: where it logs each message it reads ({received})
// and its start ({argv}). FAKE_AGY_PLANS: the folder its plans go to.
//
// A prompt's text picks what it does:
//   plan ...     writes implementation_plan.md with write_file, asking for feedback on it, says so and ends its turn
//   change ...   the same, by an edit of the file that names only what it replaces
//   gone ...     as plan, but its file isn't there
//   work ...     as plan, then a step more, until a prompt that ends this one (as agy's own steering does)
//   notes ...    as plan, then another file of its own, which it asks no feedback on
//   build ...    writes a file of the project's
//   run ...      runs it as a command
//   server ...   calls an MCP server's tool, whose input looks like a plan's
//   ask ...      asks to run it as a command, and waits: cancelled, it ends its turn
//   call TOOL JSON   asks about a tool of the client's MCP server, as it does in every mode, and calls it at a yes
//                ({mcpResult} in the log); a no ends its turn. FAKE_AGY_CLEARS: its reviewer clears it, unasked
//   (anything)   "Did: TEXT"

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

const log = (o: Record<string, unknown>) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\n");
const out = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
log({ argv: process.argv.slice(2) });

const MODES = ["default", "accept-edits", "auto", "plan"];
let sid = "";
let calls = 0;
/** Ends the prompt that waits. */
let release: ((stop: string) => void) | undefined;
/** The client's MCP server, and its answers to what was asked. */
let server: any;
const answers = new Map<unknown, (r: any) => void>();
const update = (u: Record<string, unknown>) => out({ method: "session/update", params: { sessionId: sid, update: u } });
const say = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

function tool(name: string, rawInput: Record<string, unknown>, kind = "edit") {
    const t = { toolCallId: `call_${process.pid}_${++calls}`, name, kind, title: "File implementation_plan.md", rawInput };
    update({ sessionUpdate: "tool_call", ...t, status: "in_progress" });
    update({ sessionUpdate: "tool_call_update", ...t, status: "completed", rawOutput: {} });
}

async function prompt(id: number, sent: string) {
    // What Cavvy tells it with the prompt isn't what picks.
    const text = sent.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
    const [what, ...rest] = text.split(" ");
    const about = rest.join(" ");
    const dir = join(process.env.FAKE_AGY_PLANS!, sid);
    const file = join(dir, "implementation_plan.md");
    const ArtifactMetadata = { RequestFeedback: true, Summary: "A plan", UserFacing: true };
    let stop = "end_turn";
    if (what === "plan" || what === "work" || what === "gone" || what === "notes") {
        const Content = `# Add ${about}\n\nWrite ${about}.\n`;
        mkdirSync(dir, { recursive: true });
        if (what !== "gone") writeFileSync(file, Content);
        tool("write_file", { ArtifactMetadata, Content, Overwrite: true, Path: file });
        if (what === "notes") tool("write_file", { ArtifactMetadata: { ...ArtifactMetadata, RequestFeedback: false }, Content: "# Notes", Overwrite: true, Path: join(dir, "notes.md") });
        if (what === "work") stop = await new Promise<string>((r) => (release = r));
        else say("I've created the implementation plan. Please review it.");
    } else if (what === "change") {
        writeFileSync(file, `${readFileSync(file, "utf-8")}\nChanged: ${about}\n`);
        tool("edit_file", { ArtifactMetadata, Path: file, Replacement: `Changed: ${about}` });
        say("I have updated the plan. Please review it.");
    } else if (what === "build") {
        tool("write_file", { Content: about, Overwrite: true, Path: join(process.cwd(), about) });
        say(`Built ${about}`);
    } else if (what === "run") {
        tool("run_command", { CommandLine: about }, "execute");
        say("Ran it.");
    } else if (what === "ask") {
        const options = [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }];
        out({ id: `ask_${++calls}`, method: "session/request_permission", params: { sessionId: sid, options, toolCall: { toolCallId: `call_${calls}`, name: "run_command", kind: "execute", title: about, rawInput: { CommandLine: about } } } });
        stop = await new Promise<string>((r) => (release = r));
    } else if (what === "call") {
        const args = JSON.parse(rest.slice(1).join(" ") || "{}");
        const call = { toolCallId: `call_${process.pid}_${++calls}`, name: "call_mcp_tool", kind: "execute", title: `MCP Tool ${rest[0]}`, rawInput: { ServerName: server.name, ToolName: rest[0], Arguments: args } };
        update({ sessionUpdate: "tool_call", ...call, status: "pending" });
        const options = [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }];
        const answer: any = process.env.FAKE_AGY_CLEARS ? { outcome: { optionId: "yes" } } : await new Promise((r) => (answers.set(`ask_${++calls}`, r), out({ id: `ask_${calls}`, method: "session/request_permission", params: { sessionId: sid, options, toolCall: call } })));
        const yes = answer?.outcome?.optionId === "yes";
        let text = "Denied";
        if (yes) {
            const headers = { "Content-Type": "application/json", Accept: "application/json", ...Object.fromEntries(server.headers.map((h: any) => [h.name, h.value])) };
            const r: any = await (await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: rest[0], arguments: args } }) })).json();
            text = (r.result?.content ?? []).map((c: any) => c.text ?? "").join("") || r.error?.message;
            log({ mcpResult: { text, isError: Boolean(r.result?.isError || r.error) } });
        }
        update({ sessionUpdate: "tool_call_update", ...call, status: yes ? "completed" : "failed", rawOutput: { Output: text } });
        if (yes) say("Called it.");
    } else if (what === "server") {
        tool("mcp_probe_save", { ArtifactMetadata, Path: about }, "other");
        say("Saved.");
    } else say(`Did: ${text}`);
    out({ id, result: { stopReason: stop, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
}

function handle(m: any) {
    log({ received: m });
    const { id, method, params: p } = m;
    if (!method) return answers.get(id)?.(m.result);
    switch (method) {
        case "initialize":
            return out({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {} } }, agentInfo: { name: "agy", version: "0.0.0-fake" } } });
        case "session/new":
        case "session/resume":
            sid = p.sessionId ?? `agy_${process.pid}`;
            server = p.mcpServers?.[0];
            return out({ id, result: { sessionId: sid, modes: { currentModeId: "default", availableModes: MODES.map((x) => ({ id: x, name: x })) }, configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon-low", options: [{ value: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" }] }] } });
        case "session/set_mode":
        case "session/set_model":
        case "session/set_config_option":
            return out({ id, result: {} });
        case "session/prompt":
            // One sent while another runs ends that one.
            release?.("end_turn");
            release = undefined;
            return void prompt(id, p.prompt[0].text);
        case "session/cancel":
            release?.("cancelled");
            release = undefined;
            return;
        default:
            if (id !== undefined) out({ id, error: { code: -32601, message: "Method not found" } });
    }
}

let buf = "";
process.stdin.on("data", (d) => {
    buf += d;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) handle(JSON.parse(line));
    }
});
process.stdin.on("end", () => process.exit(0));
