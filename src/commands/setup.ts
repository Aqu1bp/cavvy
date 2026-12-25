// What Cavvy is set up with: settings, memory, agents, skills, keys, hooks, and /doctor.

import { spawnSync } from "bun";
import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { BUILTIN_AGENTS, loadAgents } from "../agent/agents";
import { agentTraits } from "../agent/delegation";
import { BLOCKING_EVENTS, HOOK_EVENTS } from "../agent/hooks";
import { budgetNotice, loadMemory } from "../agent/memory";
import { loadSkills, sameSkills, skillRoots } from "../agent/skills";
import { storageDescription } from "../auth/credentials";
import { claudeModel } from "../backends/claude-agents";
import { baseCli } from "../backends/defs";
import { paths } from "../config/paths";
import { notifyAfterMs, JsonFileError, type Settings, type SettingsScope, hookConfigWarnings, readJsonForUpdate, sandboxSwitch, settingsPath, updateSettings } from "../config/settings";
import { isTrusted } from "../config/trust";
import { ACTIONS, CONTEXTS, KEYBINDINGS_DOCS } from "../keybindings/core";
import { ensureKeybindingsFile } from "../keybindings/file";
import { MODE_INFO, type PermissionMode } from "../permissions/modes";
import { sandboxEnabled, sandboxKind } from "../permissions/sandbox";
import type { ProviderListing } from "../providers/models";
import { getProvider } from "../providers/registry";
import { onServer } from "../config/role";
import { bold, padEnd, termCols, theme, truncate, width } from "../ui/ansi";
import type { App } from "../ui/app";
import type { SelectItem } from "../ui/components";
import { SelectDialog } from "../ui/dialogs";
import { notificationMode } from "../ui/notify";
import { childEnv } from "../util/env";
import { displayPath } from "../util/files";
import { gitRoot } from "../util/git";
import { modelItems } from "./models";
import { heading, withProgress } from "./shared";

export async function configCommand(app: App) {
    let index = 0;
    for (;;) {
        type K = "showThinking" | "autoCompact" | "idleCompaction" | "webSearch" | "notifications" | "followUpBehavior" | "defaultMode" | "allowBypass" | "smallModel" | "reviewModel" | "verbose";
        const s = app.settings;
        const onOff = (b: boolean | undefined) => (b ? theme.success("on") : theme.muted("off"));
        const items: SelectItem<K>[] = [
            { label: "Show thinking text", value: "showThinking", detail: onOff(s.showThinking), description: "full reasoning text when the provider returns it" },
            { label: "Auto-compact", value: "autoCompact", detail: onOff(s.autoCompact !== false), description: "summarize an API model's conversation near its context limit" },
            {
                label: "Compact while idle",
                value: "idleCompaction",
                detail: s.autoCompact === false || s.idleCompaction === false ? theme.muted("off") : s.idleCompaction === "always" ? theme.success("after 5 min too") : theme.success("after an hour"),
                description: "summarize a long conversation before its prompt cache expires (needs auto-compact)",
            },
            { label: "Web search backend", value: "webSearch", detail: s.webSearch ?? "auto", description: "auto · anthropic · brave · tavily · duckduckgo · off" },
            { label: "Notifications", value: "notifications", detail: notificationMode(s), description: `auto · terminal · bell · system · off (prompts, turns over ${notifyAfterMs(s) / 1000}s)` },
            { label: "Messages sent while working", value: "followUpBehavior", detail: s.followUpBehavior === "queue" ? "queue" : "steer", description: "steer joins the turn at its next step · queue waits for it to end (tab does the other)" },
            { label: "Default permission mode", value: "defaultMode", detail: MODE_INFO[s.permissions?.defaultMode ?? (onServer() ? "bypassPermissions" : "default")].label, description: "mode at startup" },
            // On one of the user's servers it always is, and there's nothing to turn.
            ...(onServer() ? [] : [{ label: "Bypass in shift+tab cycle", value: "allowBypass" as const, detail: onOff(s.permissions?.allowBypass), description: "lets shift+tab reach bypass permissions" }]),
            { label: "Small model", value: "smallModel", detail: s.smallModel ?? "auto", description: "for session titles and summaries" },
            { label: "Auto-mode reviewer", value: "reviewModel", detail: s.reviewModel ?? "auto", description: "checks actions in auto mode (auto: Sonnet 5.5 with an Anthropic key)" },
            { label: "Verbose output", value: "verbose", detail: onOff(app.verbose), description: "this session only (ctrl+o)" },
        ];
        const d = new SelectDialog<K>({ title: "Settings", header: [theme.muted(`Saved to ${displayPath(settingsPath("user", app.cwd), app.cwd)}. Enter to change.`)], items, initial: index, numbers: true });
        const k = (await app.requests.showDialog(d)) as K | undefined;
        if (!k) return;
        index = items.findIndex((i) => i.value === k);
        const save = (fn: (x: Settings) => void) => {
            updateSettings("user", app.cwd, fn);
            app.reloadSettings();
        };
        switch (k) {
            case "showThinking":
                save((x) => (x.showThinking = !s.showThinking));
                break;
            case "autoCompact":
                save((x) => (x.autoCompact = s.autoCompact === false));
                break;
            case "idleCompaction": {
                // On (one-hour caches) → five-minute ones too → off → on.
                const next = s.idleCompaction === false ? undefined : s.idleCompaction === "always" ? false : "always";
                save((x) => (x.idleCompaction = next));
                break;
            }
            case "webSearch": {
                const order = ["auto", "anthropic", "brave", "tavily", "duckduckgo", "off"] as const;
                const next = order[(order.indexOf(s.webSearch ?? "auto") + 1) % order.length]!;
                save((x) => (x.webSearch = next));
                app.agent?.searchesNatively(app.nativeSearch());
                break;
            }
            case "notifications": {
                const order = ["auto", "terminal", "bell", "system", "off"] as const;
                const next = order[(order.indexOf(notificationMode(s)) + 1) % order.length]!;
                save((x) => (x.notifications = next));
                break;
            }
            case "defaultMode": {
                // On one of the user's servers Bypass is where it starts, so it's one of the choices there.
                const order: PermissionMode[] = ["default", "acceptEdits", "plan", "auto", ...(onServer() ? (["bypassPermissions"] as const) : [])];
                const cur = s.permissions?.defaultMode ?? (onServer() ? "bypassPermissions" : "default");
                const next = order[(order.indexOf(cur) + 1) % order.length]!;
                save((x) => ((x.permissions ??= {}).defaultMode = next));
                break;
            }
            case "allowBypass":
                save((x) => ((x.permissions ??= {}).allowBypass = !s.permissions?.allowBypass));
                break;
            case "followUpBehavior":
                save((x) => (x.followUpBehavior = s.followUpBehavior === "queue" ? undefined : "queue"));
                break;
            case "smallModel": {
                const items2: SelectItem<string>[] = [{ label: "Auto", value: "", description: "the cheapest model from the current provider" }, ...(await modelItems(app)).filter((i) => !i.value.startsWith("login:") && !i.disabled)];
                const pick = (await app.requests.showDialog(new SelectDialog<string>({ title: "Small model", items: items2, searchable: true, current: (v) => v === (s.smallModel ?? "") }))) as string | undefined;
                if (pick !== undefined) save((x) => (x.smallModel = pick || undefined));
                break;
            }
            case "reviewModel": {
                // Claude Code and Codex run whole turns: they can't answer a one-off request.
                const api = (ref: string) => getProvider(ref.split(":")[0] ?? "")?.kind !== "agent";
                const items2: SelectItem<string>[] = [{ label: "Auto", value: "", description: "Claude Sonnet 5.5 with an Anthropic key, else the session's model" }, ...(await modelItems(app)).filter((i) => !i.value.startsWith("login:") && !i.disabled && api(i.value))];
                const pick = (await app.requests.showDialog(new SelectDialog<string>({ title: "Auto-mode reviewer", items: items2, searchable: true, current: (v) => v === (s.reviewModel ?? "") }))) as string | undefined;
                if (pick !== undefined) save((x) => (x.reviewModel = pick || undefined));
                break;
            }
            case "verbose":
                app.toggleVerbose();
                break;
        }
    }
}

export async function memoryCommand(app: App) {
    const files = loadMemory(app.cwd);
    const root = gitRoot(app.cwd) ?? app.cwd;
    const candidates: SelectItem<string>[] = [
        ...files.map((f) => ({ label: displayPath(f.path, app.cwd), value: f.path, description: `${f.scope} · ${Math.round(f.content.length / 100) / 10} KB` })),
    ];
    for (const [label, p] of [
        ["Project memory (CAVVY.md)", join(root, "CAVVY.md")],
        ["Local project memory (CAVVY.local.md)", join(root, "CAVVY.local.md")],
        ["User memory", paths.userMemory()],
    ] as const) {
        if (!files.some((f) => f.path === p)) candidates.push({ label: theme.muted(`+ ${label}`), value: p, description: "create" });
    }
    const pick = (await app.requests.showDialog(new SelectDialog<string>({ title: "Memory files", header: [theme.muted("Loaded into the system prompt at the start of a session. Select one to edit in $EDITOR."), ...(files.budget ? [theme.warning(budgetNotice(files, (p) => displayPath(p, app.cwd)))] : [])], items: candidates, numbers: true }))) as string | undefined;
    if (!pick) return;
    const before = existsSync(pick) ? readFileSync(pick, "utf-8") : "";
    const editor = process.env.VISUAL || process.env.EDITOR || "vi";
    await app.screen.suspend(() => {
        spawnSync(["sh", "-c", `${editor} "$1"`, "sh", pick], { stdio: ["inherit", "inherit", "inherit"], env: childEnv() });
    });
    const after = existsSync(pick) ? readFileSync(pick, "utf-8") : "";
    if (after !== before) {
        app.notice(`Updated ${displayPath(pick, app.cwd)}`);
        app.agent?.addReminder(`The user edited the memory file ${displayPath(pick, app.cwd)}. Its current contents (these instructions take precedence over the earlier version):\n${after.slice(0, 40_000)}`);
    }
    app.renderLive();
}

export function agentsCommand(app: App) {
    const agents = loadAgents(app.cwd);
    // On Claude Code its own Agent tool runs them, except those on another provider's model (the delegate tool's).
    const claude = baseCli(app.model?.provider) === "claude-code";
    const lines = ["", heading("Sub-agents"), theme.muted(claude ? "  Claude Code runs these with its own Agent tool (built-in ones are its own)." : "  The model starts these with the Task tool.")];
    for (const a of agents) {
        const where = claude && a.source !== "builtin" && !claudeModel(a.model) ? "through delegate on Claude Code" : "";
        lines.push(`  ${bold(a.name)} ${theme.muted(`(${[a.source, ...agentTraits(a), where].filter(Boolean).join(", ")})`)}`);
        lines.push(theme.muted(`    ${truncate(a.description, termCols() - 8)}`));
        const more = [
            a.tools?.length ? `tools: ${a.tools.join(", ")}` : "",
            a.disallowedTools?.length ? `disallowed tools: ${a.disallowedTools.join(", ")}` : "",
            a.maxTurns ? `max turns: ${a.maxTurns}` : "",
            a.skills?.length ? `skills: ${a.skills.join(", ")}` : "",
            a.mcpServers?.length ? `MCP: ${a.mcpServers.map((s) => s.name + (s.config ? " (own)" : "")).join(", ")}` : "",
            a.hooks ? `hooks: ${Object.entries(a.hooks).map(([e, l]) => `${e}${(l?.length ?? 0) > 1 ? ` ×${l!.length}` : ""}`).join(", ")}` : "",
        ].filter(Boolean);
        for (const m of more) lines.push(theme.subtle(`    ${truncate(m, termCols() - 6)}`));
        for (const w of a.warnings ?? []) lines.push(theme.warning(`    ⚠ ${truncate(w, termCols() - 8)}`));
    }
    if (agents.length === BUILTIN_AGENTS.length) lines.push("", theme.muted(`  Add your own as markdown files in ${displayPath(paths.userAgents(), app.cwd)}/ or .cavvy/agents/ (frontmatter: name, description, tools, disallowedTools, model, permissionMode, effort, maxTurns, isolation, background, memory, skills, mcpServers, hooks).`));
    app.print(lines);
}

export function skillsCommand(app: App, args: string) {
    // Read again, so a skill added since startup shows up (and runs) without a restart.
    app.skills = sameSkills(app.skills, loadSkills(app.cwd, app.init.trusted));
    const q = args.trim().toLowerCase();
    const skills = app.skills.filter((s) => !q || s.name.includes(q) || s.description.toLowerCase().includes(q));
    app.print((cols) => {
        const lines = ["", heading("Skills"), theme.muted(`  /name runs one, $name adds one to a prompt, and the model loads them when they fit.`)];
        for (const s of skills) {
            const who = !s.userInvocable ? "model only" : !s.modelInvocable ? "you only" : undefined;
            lines.push(`  ${bold(s.name)}${s.argumentHint ? " " + theme.subtle(s.argumentHint) : ""} ${theme.muted(`(${[s.source, who].filter(Boolean).join(", ")})`)}`);
            lines.push(theme.muted(`    ${truncate(s.description, cols - 8)}`));
            // The end of a long path says which skill it is.
            const path = displayPath(s.file, app.cwd);
            lines.push(theme.subtle(`    ${path.length > cols - 8 ? "…" + path.slice(path.length - (cols - 9)) : path}`));
        }
        if (!skills.length) lines.push(theme.muted(q ? `  No skill matches "${q}".` : "  None yet."));
        if (!app.skills.length) {
            const dirs = skillRoots(app.cwd, app.init.trusted).map((r) => displayPath(r.dir, app.cwd) + "/");
            lines.push(theme.muted(`  Add one as <name>/SKILL.md in ${dirs.join(", ")} (frontmatter: name, description).`));
        }
        if (!app.init.trusted) lines.push(theme.warning("  This folder isn't trusted, so its skills (.cavvy/skills, .claude/skills) are ignored."));
        return lines;
    });
}

/** The keys and what they do now, after the keybindings file. */
export function keyHelp(app: App, cols: number): string[] {
    const items: string[] = [];
    for (const a of ACTIONS) {
        const keys = app.keyboard.keys.all(a.id);
        if (!a.defaults.tui) continue;
        const shown = keys.length ? keys.map((k) => (k === "escape" ? "esc" : k)).join("/") : theme.subtle("unbound");
        items.push(`${bold(shown)} ${a.description.toLowerCase()}${app.keyboard.keys.keymap.customized.has(a.id) ? theme.accent(" *") : ""}`);
    }
    items.push(`${bold("ctrl+c ×2")} exit`);
    const lines: string[] = [];
    let line = " ";
    for (const it of items) {
        if (width(line) + width(it) + 4 > cols - 1 && line.trim()) {
            lines.push(line);
            line = " ";
        }
        line += `   ${it}`;
    }
    if (line.trim()) lines.push(line);
    lines.push(theme.subtle(`  Change them in ${displayPath(app.keyboard.keys.path, app.cwd)} (/keybindings)${app.keyboard.keys.keymap.customized.size ? "; * is a custom key" : ""}.`));
    return lines;
}

export async function keybindingsCommand(app: App, args: string) {
    const path = app.keyboard.keys.path;
    if (args.trim() === "edit") {
        ensureKeybindingsFile(path);
        const editor = process.env.VISUAL || process.env.EDITOR || "vi";
        await app.screen.suspend(() => {
            spawnSync(["sh", "-c", `${editor} "$1"`, "sh", path], { stdio: ["inherit", "inherit", "inherit"], env: childEnv() });
        });
        app.renderLive();
        return;
    }
    const km = app.keyboard.keys.keymap;
    const lines = ["", heading("Keybindings")];
    lines.push(theme.muted(`  File: ${displayPath(path, app.cwd)}${existsSync(path) ? "" : " (not created yet: /keybindings edit creates it)"}`));
    lines.push(theme.muted("  Changes apply when you save. /keybindings edit opens it in $EDITOR. Same format as Claude Code's."));
    lines.push(theme.subtle(`  e.g. { "bindings": [{ "context": "Chat", "bindings": { "ctrl+e": "chat:externalEditor", "ctrl+g": null } }] }`));
    const keyW = Math.min(36, Math.max(16, ...ACTIONS.filter((a) => a.defaults.tui).map((a) => width(app.keyboard.keys.all(a.id).join(", ")) + 2)));
    for (const ctx of CONTEXTS) {
        const actions = ACTIONS.filter((a) => a.context === ctx && a.defaults.tui);
        if (!actions.length) continue;
        lines.push("", `  ${bold(ctx)}`);
        for (const a of actions) {
            const keys = app.keyboard.keys.all(a.id);
            const shown = keys.length ? keys.join(", ") : theme.subtle("not bound");
            lines.push(truncate(`    ${padEnd(km.customized.has(a.id) ? theme.accent(shown) : shown, keyW)}${padEnd(theme.muted(a.id), 24)}${theme.subtle(a.description)}`, termCols() - 1));
        }
    }
    if (km.issues.length) {
        lines.push("", `  ${bold("Problems")}`);
        for (const i of km.issues) lines.push(`    ${i.level === "error" ? theme.error("✘") : theme.warning("!")} ${i.message}`);
    }
    lines.push("", theme.subtle(`  Modifiers: ctrl, alt (opt, meta), shift, mod (ctrl in the terminal). Chords: "ctrl+x ctrl+e".`), theme.subtle(`  Docs: ${KEYBINDINGS_DOCS}`));
    app.print(lines);
}

export function hooksCommand(app: App) {
    const h = app.settings.hooks ?? {};
    const lines = ["", heading("Hooks")];
    let any = false;
    for (const event of HOOK_EVENTS) {
        const list = h[event] ?? [];
        if (!list.length) continue;
        any = true;
        lines.push(`  ${bold(event)}${BLOCKING_EVENTS.has(event) || event === "PermissionRequest" ? "" : theme.subtle(" (informational)")}`);
        for (const x of list) {
            const what = x.type === "http" ? `POST ${x.url}` : x.type === "prompt" ? `prompt: ${truncate(x.prompt ?? "", 60)}` : x.type === "mcp_tool" ? `mcp__${x.server}__${x.tool}` : [x.command, ...(x.args ?? [])].join(" ");
            const notes = [x.if ? `if ${x.if}` : "", x.async ? "async" : "", x.timeout ? `timeout ${x.timeout}s` : ""].filter(Boolean).join(", ");
            lines.push(`    ${theme.muted(x.matcher ? `[${x.matcher}]` : "[*]")} ${what}${notes ? theme.subtle(` (${notes})`) : ""}${x.plugin ? theme.subtle(` (plugin ${x.plugin})`) : ""}`);
        }
    }
    if (!any) lines.push(theme.muted("  None configured."));
    for (const w of hookConfigWarnings(app.settings)) lines.push(theme.warning(`  Skipped: ${w.replace(/^hooks: /, "")}`));
    lines.push(
        theme.muted(`  Configure under "hooks" in settings (Claude Code's format works too). A command hook gets JSON on stdin; exit code 2 blocks the action and shows stderr to the model (informational events can't block). Hooks can also be http, prompt or mcp_tool.`),
        ...(app.init.trusted ? [] : [theme.warning("  This folder isn't trusted, so project hooks are ignored.")]),
    );
    app.print(lines);
}

export async function doctorCommand(app: App) {
    const ok = (s: string) => `  ${theme.success("✔")} ${s}`;
    const bad = (s: string) => `  ${theme.error("✘")} ${s}`;
    const warn = (s: string) => `  ${theme.warning("!")} ${s}`;
    const lines = ["", heading("Doctor")];
    lines.push(ok(`Bun ${Bun.version} on ${process.platform}/${process.arch}`));
    lines.push(process.stdout.isTTY ? ok(`Terminal ${process.stdout.columns}×${process.stdout.rows} (${process.env.TERM_PROGRAM ?? process.env.TERM ?? "unknown"})`) : warn("stdout is not a TTY"));
    lines.push(ok(`Keys are stored in ${await storageDescription()}`));
    lines.push(Bun.which("git") ? ok("git found") : warn("git not found: git context and @-file completion are limited"));
    lines.push(Bun.which("rg") ? ok("ripgrep found (fast Grep)") : warn("ripgrep (rg) not found: Grep falls back to a slower built-in search"));
    const sandbox = sandboxKind();
    if (sandboxSwitch(app.settings) === false) lines.push(warn('The auto-mode sandbox is off ("sandbox": false): auto mode sends every shell command to its reviewer'));
    else if (sandbox && sandboxEnabled(app.settings.sandbox)) lines.push(ok(`Auto mode runs shell commands in a sandbox (${sandbox === "seatbelt" ? "Seatbelt" : "bubblewrap, experimental"})`));
    else if (sandbox === "bwrap") lines.push(warn('bubblewrap is here, but the Linux sandbox is experimental and off unless "sandbox": true: auto mode sends every shell command to its reviewer'));
    else lines.push(warn(`No sandbox here${process.platform === "linux" ? " (install bubblewrap, and allow unprivileged user namespaces)" : ""}: auto mode sends every shell command to its reviewer`));
    for (const scope of ["user", "project", "local"] as SettingsScope[]) {
        const f = settingsPath(scope, app.cwd);
        if (!existsSync(f)) continue;
        try {
            // The settings loader's parser: comments and trailing commas are fine.
            readJsonForUpdate(f);
            lines.push(ok(`${displayPath(f, app.cwd)} parses`));
        } catch (e) {
            // Not the parser's message: it can quote what's in the file.
            lines.push(bad(`${displayPath(f, app.cwd)}: ${e instanceof JsonFileError ? "isn't valid JSON" : (e as Error).message}`));
        }
    }
    if (existsSync(paths.credentialsFile())) {
        const mode = statSync(paths.credentialsFile()).mode & 0o777;
        lines.push(mode & 0o077 ? bad(`${paths.credentialsFile()} is readable by others (mode ${mode.toString(8)})`) : ok(`${displayPath(paths.credentialsFile(), app.cwd)} is private (600)`));
    }
    lines.push(isTrusted(app.cwd) ? ok("This folder is trusted") : warn("This folder isn't trusted: project settings, hooks and .mcp.json servers are ignored"));
    app.print(lines);
    const listings = await withProgress(app, [theme.permission(bold("Checking providers…"))], () => app.refreshListings(true));
    const out: string[] = [];
    for (const l of (listings ?? []) as ProviderListing[]) {
        if (l.status === "ok" || l.status === "cached") out.push(ok(`${l.provider.name}: ${l.models.length} models`));
        else if (l.status === "offline") continue;
        else out.push(bad(`${l.provider.name}: ${l.error ?? l.status}`));
    }
    if (!out.length) out.push(warn("No providers configured; run /login"));
    for (const s of app.mcp.servers.values()) out.push(s.status === "connected" ? ok(`MCP ${s.name}: ${s.tools.length} tools`) : s.status === "failed" ? bad(`MCP ${s.name}: ${(s.error ?? "").split("\n")[0]}`) : warn(`MCP ${s.name}: ${s.status}`));
    app.print(out);
}
