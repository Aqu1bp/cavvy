// One request, one set of choices and one interpretation of each answer.
// The terminal draws these directly. The runtime adds interaction ids and a file diff.
import { existsSync } from "fs";
import { basename, join } from "path";
import type { PermissionRequest, PermissionResponse } from "../agent/agent";
import { localFolderOf } from "../config/shared-local";
import { GIT_TOOL_HEADINGS } from "../tools/git-tools";
import { GITHUB_TOOL_HEADINGS } from "../tools/github-tools";
import { BROWSER_TOOL_HEADINGS } from "../tools/browser-tools";
import { SIMULATOR_TOOL_HEADINGS } from "../tools/simulator-tools";
import { COMPUTER_TOOL_HEADINGS } from "../tools/computer-tools";
import { isShellTool } from "../tools/types";
import { displayPath } from "../util/files";
import { hidesChange } from "../util/hidden-change";
import { redact, redactValues } from "../util/redact";
import type { PermissionInfo, PermissionOption } from "./approval-info";
import { bashGrantLabel, domainGrantLabel, toolPath } from "./rules";

interface ApprovalEdit {
    path: string;
    before: string | null;
    after: string;
    /** Check only when the host can show the diff. */
    hidden(): boolean;
}

export function permissionPrompt(req: PermissionRequest, root: string, cwd: string) {
    const { tool, decision } = req;
    const input = req.input ?? {};
    // A rule kept for good ("always") isn't offered where it would allow far more than what's asked: a command asked
    // about for the file or hosts it names (the rule is for every such command, and is matched before those are
    // looked at), or what auto mode says it asks about every time. The choice for the session stays.
    const specific = isShellTool(tool.name) && (decision.sensitive || decision.listedHosts?.length);
    const suggestions = specific || decision.everyTime ? [] : [...(decision.suggestions ?? [])];
    // Where the rule is saved: a worktree made for a session shares its main checkout's (localFolderOf).
    const project = localFolderOf(root);
    const projectName = redact(basename(project) || project);
    const inProject = (): PermissionOption => ({ id: "always", label: `Always allow in ${projectName}`, short: "Always allow" });
    let edit: ApprovalEdit | undefined;
    const it: PermissionInfo = {
        toolName: redact(tool.name),
        category: tool.category,
        title: redact(req.title),
        heading: "Use a tool",
        options: [{ id: "yes", label: "Allow once" }],
        dangerous: decision.dangerous,
        reason: decision.reason ? redact(decision.reason) : undefined,
        classifierReason: req.classifierReason ? redact(req.classifierReason) : undefined,
        plain: req.summary ? redact(req.summary) : undefined,
        plainLabel: req.summary ? "AI summary" : undefined,
        agentLabel: req.agentLabel && redact(req.agentLabel),
    };
    // A shell grant is commands or paths (shown as code); any other is in words ("browser actions").
    if (decision.grant) it.options.push({ id: "session", label: isShellTool(tool.name) ? `Allow \`${redact(decision.grant.label)}\` for the session` : `Allow ${redact(decision.grant.label)} this session` });
    if (req.preview?.summary) it.summary = redact(req.preview.summary);
    if (isShellTool(tool.name)) {
        it.heading = tool.name === "Monitor" ? "Watch a command's output" : req.secrets?.length ? "Run a shell command with secrets" : "Run a shell command";
        it.command = redact(String(input.command ?? ""));
        if (input.description) it.description = redact(String(input.description));
        if (req.secrets?.length) it.secrets = req.secrets.map(redact);
        if (decision.sandbox && Array.isArray(input.allowedHosts)) it.hosts = input.allowedHosts.map((h: unknown) => redact(String(h)));
        if (!decision.dangerous && suggestions.length) {
            const label = redact(bashGrantLabel(suggestions));
            // On its button the commands are code: a backtick in one's name would end that early.
            it.options.push({ id: "always", label: `Always allow \`${label}\` in ${projectName}`, short: `Always allow \`${label.replaceAll("`", "'")}\`` });
        }
    } else if (tool.category === "edit") {
        const p = toolPath(tool.name, input) ?? "";
        const abs = p.startsWith("/") ? p : join(cwd, p);
        const exists = existsSync(abs);
        it.heading = tool.name === "Write" ? (exists ? "Overwrite a file" : "Create a file") : tool.name === "NotebookEdit" ? "Edit a notebook" : "Edit a file";
        it.path = redact(displayPath(abs, root));
        const diff = req.preview?.diff;
        if (diff) {
            edit = {
                path: it.path,
                before: diff.before === "" && !exists ? null : redact(diff.before),
                after: redact(diff.after),
                hidden: () => hidesChange(diff.before, diff.after),
            };
        }
        if (decision.offerAcceptEdits) it.options.push({ id: "session-edits", label: "Allow all edits this session" });
        else if (suggestions.length) it.options.push({ id: "always", label: `Allow edits in ${redact(suggestions[0]!.replace(/^Edit\(\/?(.*?)\/\*\*\)$/, "$1"))} this session` });
    } else if (tool.category === "read") {
        it.heading = "Read outside the workspace";
        it.path = redact(toolPath(tool.name, input) ?? "");
        if (suggestions.length) it.options.push({ id: "always", label: `Allow reading ${redact(suggestions[0]!.replace(/^Read\(\/?(.*?)\/\*\*\)$/, "$1"))} this session` });
    } else if (tool.name === "WebFetch") {
        it.heading = "Fetch a web page";
        it.url = redact(String(input.url ?? ""));
        if (input.prompt) it.description = redact(String(input.prompt)).slice(0, 300);
        if (suggestions.length) it.options.push({ id: "always", label: `Always allow ${redact(domainGrantLabel(suggestions[0]!))}` });
    } else if (SIMULATOR_TOOL_HEADINGS[tool.name]) {
        // What it does ("Start iPhone 17", "Tap e4 on the simulator") heads the prompt where the preview says.
        it.heading = req.preview?.summary ? redact(req.preview.summary) : SIMULATOR_TOOL_HEADINGS[tool.name]!;
    } else if (COMPUTER_TOOL_HEADINGS[tool.name]) {
        // What it does in which app ("Click button "Save" in Notes"), and a long text it types in full.
        it.heading = req.preview?.summary ? redact(req.preview.summary) : COMPUTER_TOOL_HEADINGS[tool.name]!;
        if (req.preview?.body) it.command = redact(req.preview.body);
        if (suggestions.length && decision.grant) it.options.push({ id: "always", label: `Always allow ${redact(decision.grant.label)} in ${projectName}`, short: `Always allow ${redact(decision.grant.label)}` });
    } else if (BROWSER_TOOL_HEADINGS[tool.name]) {
        it.heading = BROWSER_TOOL_HEADINGS[tool.name]!;
        if (tool.name === "BrowserNavigate") it.url = redact(String(input.url ?? ""));
        else if (tool.name === "BrowserAct") {
            // What it does to which element ("Click button "Save""), on the page it's on.
            if (req.preview?.summary) it.heading = redact(req.preview.summary);
            const page = req.preview?.body ? redact(req.preview.body).replace(/^https?:\/\//, "").replace(/\/$/, "") : "";
            it.where = page ? `In the browser · ${page}` : "In the browser";
        } else {
            if (req.preview?.body) it.command = redact(req.preview.body);
            if (req.preview?.summary && req.preview.summary !== it.heading) it.description = redact(req.preview.summary);
        }
        if (suggestions.length) it.options.push(tool.name === "BrowserNavigate" ? { id: "always", label: `Always allow ${redact(domainGrantLabel(suggestions[0]!))}` } : inProject());
    } else if (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name]) {
        it.heading = (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name])!;
        if (req.preview?.body) it.command = redact(req.preview.body);
        if (req.preview?.summary) it.description = redact(req.preview.summary);
        if (suggestions.length) it.options.push(inProject());
    } else if (tool.name === "SendToSession" || tool.name === "StartSession") {
        // To which session ("Send a message to “Fix login”"), and all it's told, scrolling as a command does.
        it.heading = req.preview?.summary ? redact(req.preview.summary) : tool.name === "StartSession" ? "Start a session" : "Send a message to another session";
        if (req.preview?.body) it.command = redact(req.preview.body);
        if (suggestions.length) it.options.push(inProject());
    } else if (tool.name === "Workflow") {
        // An agent CLI's workflow (Antigravity's run_workflow): the script it would run, as a command's card shows it.
        it.heading = "Run a workflow";
        const script = [input.Script, input.script, input.ScriptPath, input.scriptPath].find((v) => typeof v === "string" && v.trim());
        if (script) it.command = redact(String(script));
        const what = [input.Description, input.description].find((v) => typeof v === "string" && v.trim());
        if (what) it.description = redact(String(what));
    } else if (tool.category === "mcp") {
        // Its own name in words ("Create issue"), and the server it's from.
        const m = /^mcp__(.+?)__(.+)$/.exec(tool.name);
        const words = m ? m[2]!.replace(/[_-]+/g, " ").trim() : tool.name;
        it.heading = redact(words.charAt(0).toUpperCase() + words.slice(1));
        if (m) it.where = `From ${redact(m[1]!)}`;
        // Its arguments, when it has any (a CLI may not say them: Antigravity's asks don't).
        if (Object.keys(input).length) it.json = redact(JSON.stringify(redactValues(input), null, 2)).slice(0, 6000);
        if (suggestions.length) it.options.push(inProject());
    }
    if (req.always) it.options.push({ id: "always", label: req.always });
    it.options.push({ id: "no", label: "Deny" });

    // Keep the path and rule that were asked about, even if the user has since changed folders.
    function answer(choice: PermissionOption["id"] | undefined, feedback?: string): PermissionResponse {
        if (req.signal?.aborted) return { allow: false };
        if (choice === undefined) return { allow: false, unanswered: true };
        if (!it.options.some((o) => o.id === choice)) return { allow: false };
        switch (choice) {
            case "yes":
                return { allow: true };
            case "session":
                return { allow: true, grant: true };
            case "always":
                if (req.always) return { allow: true, always: true };
                return { allow: true, rules: suggestions, scope: tool.category === "read" || tool.category === "edit" ? "session" : "local" };
            case "session-edits":
                return { allow: true, setMode: "acceptEdits" };
            case "no":
                return feedback?.trim() ? { allow: false, feedback: feedback.trim() } : { allow: false };
        }
    }
    return { details: it, edit, answer };
}
