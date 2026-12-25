// Slash commands for the interactive app.

import { join } from "path";
import { type CustomCommand, expandCommand, pluginCommandFor } from "../agent/custom-commands";
import { parseGoalCommand } from "../agent/goal";
import { type Skill, formatSkill, loadSkills, sameSkills } from "../agent/skills";
import { baseCli } from "../backends/defs";
import { cliRunsSkill } from "../backends/native-skills";
import { APP_TITLE, APP_VERSION, paths } from "../config/paths";
import { updateSettings } from "../config/settings";
import { visible } from "../mcp/approval";
import { MODE_INFO, PERMISSION_MODES } from "../permissions/modes";
import { runsPluginCommand } from "../plugins/native";
import { bold, padEnd, theme, truncate, width } from "../ui/ansi";
import type { App } from "../ui/app";
import type { Draft } from "../ui/editor";
import { renderMarkdown } from "../ui/markdown";
import { MODE_COLOR } from "../ui/mode-colors";
import { renderTodos } from "../ui/transcript-lines";
import { displayPath } from "../util/files";
import { redact } from "../util/redact";
import { accountCommand, loginCommand, logoutCommand, providersCommand, secretsCommand } from "./accounts";
import { mcpCommand } from "./mcp";
import { effortCommand, fastCommand, modelCommand } from "./models";
import { addDirCommand, modeCommand, permissionsCommand, trustCommand } from "./permissions";
import { pluginCommand } from "./plugins";
import { rewindCommand } from "./rewind";
import { bashesCommand, contextCommand, costCommand, exportCommand, forkCommand, goalCommand, loopCommand, queueCommand, resumeCommand, schedulesCommand, stashCommand, statusCommand, tasksCommand } from "./sessions";
import { agentsCommand, configCommand, doctorCommand, hooksCommand, keyHelp, keybindingsCommand, memoryCommand, skillsCommand } from "./setup";
import { copyToClipboard, heading, withProgress } from "./shared";
import { INIT_PROMPT, reviewPrompt } from "../agent/command-prompts";

export interface Command {
    name: string;
    aliases?: string[];
    description: string;
    /** Argument hint; commands with arguments aren't run straight from the menu. */
    args?: string;
    /** Usable while a response is streaming. */
    whileBusy?: boolean;
    /** Don't echo "> /name" (commands that start a turn print the prompt themselves). */
    noEcho?: boolean;
    hidden?: boolean;
    custom?: CustomCommand;
    skill?: Skill;
    /** Starts a model turn, which takes the images typed with the command (`draft`). Other commands refuse images. */
    images?: boolean;
    /** An MCP server's prompt (mcp__server__prompt): fetched, then sent as the prompt. */
    mcpPrompt?: boolean;
    run(app: App, args: string, draft?: Draft): Promise<void> | void;
}

// ---------------------------------------------------------------------------
// Registry

const BUILTIN: Command[] = [
    { name: "help", aliases: ["?"], description: "Show commands and shortcuts", whileBusy: true, run: (app) => helpCommand(app) },
    { name: "model", description: "Pick a model from every configured provider", args: "[provider:model]", run: modelCommand },
    { name: "login", description: "Add an API key or CLI account", args: "[provider|custom] [add|account-id]", run: loginCommand },
    { name: "account", description: "Choose the session account for Claude Code or Codex", args: "[provider] [account-id]", run: accountCommand },
    { name: "logout", description: "Remove a stored API key", run: logoutCommand },
    { name: "providers", description: "Providers, key status and endpoints", whileBusy: true, run: (app) => providersCommand(app) },
    { name: "fast", description: "Toggle fast service on supported models (higher usage/cost)", args: "[on|off|status]", run: fastCommand },
    { name: "effort", description: "Set reasoning effort (low … max)", args: "[level]", run: effortCommand },
    { name: "permissions", aliases: ["allowed-tools"], description: "View and edit allow / ask / deny rules", run: permissionsCommand },
    { name: "mode", description: "Switch permission mode (manual, accept edits, plan, auto, bypass)", args: "[mode]", whileBusy: true, run: modeCommand },
    {
        name: "plan",
        description: "Enter plan mode (optionally with a task)",
        args: "[task]",
        noEcho: true,
        images: true,
        run: async (app, args, draft) => {
            app.setMode("plan");
            app.print(["", `${MODE_COLOR.plan(MODE_INFO.plan.symbol)} ${bold("Plan mode")} ${theme.muted(MODE_INFO.plan.description)}`]);
            if (args) await app.startTurn(args, { draft });
        },
    },
    {
        name: "clear",
        aliases: ["new", "reset"],
        description: "Start a fresh conversation (the old one stays resumable)",
        noEcho: true,
        run: (app) => {
            app.newSession();
            app.lastResponse = "";
            app.screen.clearScreen();
            app.printWelcome();
        },
    },
    {
        name: "compact",
        description: "Summarize the conversation to free up context",
        args: "[instructions]",
        run: async (app, args) => {
            if (!app.agent) return app.notice("No model configured.", "error");
            if (app.session.messageCount < 2) return app.notice("Nothing to compact yet.");
            // Asked for: work, unlike a compaction while idle (Session.worked).
            app.session.worked(Date.now(), true);
            await app.runTask("Compacting conversation", (signal) => app.agent!.context.compact({ auto: false, signal, instructions: args || undefined }));
        },
    },
    {
        name: "summary",
        description: "Show the latest compaction summary",
        whileBusy: true,
        hidden: true,
        run: (app) => {
            const summary = app.session.summary;
            if (!summary) return app.notice("No compaction has happened in this session.");
            app.print((cols) => ["", ...renderMarkdown(summary, cols - 4).map((l) => "  " + l)]);
        },
    },
    { name: "cost", description: "Token usage and cost for this session", whileBusy: true, run: (app) => costCommand(app) },
    { name: "queue", description: "Messages waiting for the turn: send one now, reorder, edit or remove", whileBusy: true, run: (app) => queueCommand(app) },
    { name: "stash", description: "Prompts you've stashed: bring one back or remove it", whileBusy: true, run: (app) => stashCommand(app) },
    { name: "tasks", description: "Background work: sub-agents, shells and monitors, and tasks delegated to other models (stop them with /tasks stop)", args: "[stop <task-id|all> | restart]", whileBusy: true, run: (app, args) => tasksCommand(app, args) },
    { name: "context", description: "How much of the context window is used", whileBusy: true, run: (app) => contextCommand(app) },
    { name: "status", description: "Version, model, key source, mode, MCP, memory", whileBusy: true, run: (app) => statusCommand(app) },
    { name: "resume", aliases: ["continue"], description: "Resume an earlier conversation", args: "[session-id]", run: resumeCommand },
    { name: "rewind", description: "Go back to before an earlier prompt: restore files, the conversation, or both", noEcho: true, run: rewindCommand },
    { name: "fork", description: "Continue in a new session from here, keeping this one as it is", run: forkCommand },
    { name: "rename", description: "Name this conversation", args: "<title>", run: (app, args) => (args ? (app.session.setTitle(args), app.notice(`Renamed to "${args}"`)) : app.notice("Usage: /rename <title>", "error")) },
    { name: "export", description: "Save the conversation as markdown (or --copy)", args: "[file|--copy]", run: exportCommand },
    {
        name: "copy",
        description: "Copy the last response to the clipboard",
        whileBusy: true,
        run: async (app) => (app.lastResponse ? app.notice(`Copied the last response to the ${await copyToClipboard(app.lastResponse)}.`) : app.notice("Nothing to copy yet.")),
    },
    { name: "goal", description: "Keep working until a condition holds (/goal clear stops)", args: "[condition]", whileBusy: true, noEcho: true, images: true, run: goalCommand },
    { name: "init", description: "Create a CAVVY.md with notes about this codebase", noEcho: true, images: true, run: (app, _args, draft) => app.startTurn(INIT_PROMPT, { display: "/init", kind: "command", draft }) },
    { name: "review", description: "Review the current changes (or a PR number) for bugs", args: "[pr-number|focus]", noEcho: true, images: true, run: (app, args, draft) => app.startTurn(reviewPrompt(args), { display: `/review${args ? " " + args : ""}`, kind: "command", draft }) },
    { name: "memory", description: "Edit memory files (CAVVY.md)", run: memoryCommand },
    { name: "config", aliases: ["settings"], description: "Change settings", run: configCommand },
    { name: "thinking", description: "Toggle showing the model's thinking text", whileBusy: true, run: (app) => {
        updateSettings("user", app.cwd, (s) => (s.showThinking = !app.settings.showThinking));
        app.reloadSettings();
        app.notice(`Thinking text ${app.settings.showThinking ? "shown" : "hidden"}`);
    } },
    { name: "mcp", description: "MCP servers: status, approval, tools, reconnect", run: mcpCommand },
    { name: "plugin", aliases: ["plugins"], description: "Browse, install and manage plugins and marketplaces", args: "[install|uninstall|enable|disable|update|marketplace …]", run: pluginCommand },
    { name: "agents", description: "List sub-agents", whileBusy: true, run: (app) => agentsCommand(app) },
    { name: "skills", description: "List skills (and pick up new ones)", args: "[filter]", whileBusy: true, run: skillsCommand },
    { name: "keybindings", description: "Customize keyboard shortcuts (keybindings.json)", args: "[edit]", whileBusy: true, run: keybindingsCommand },
    { name: "hooks", description: "List configured hooks", whileBusy: true, run: (app) => hooksCommand(app) },
    { name: "trust", description: "Trust this folder (MCP approvals, diagnostics after edits)", run: (app) => trustCommand(app) },
    { name: "todos", description: "Show the current todo list", whileBusy: true, run: (app) => {
            const todos = app.toolState.todos.map((t) => ({ ...t }));
            if (!todos.length) return app.notice("No todos.");
            app.print((cols) => ["", heading("Todos"), ...renderTodos(todos, cols)]);
        } },
    { name: "bashes", aliases: ["monitors"], description: "List and stop background shells and monitors", run: bashesCommand },
    { name: "loop", description: "Run a prompt now and then every interval (default 10m); /loop stop stops it", args: "[interval] <prompt>", whileBusy: true, run: (app, args) => loopCommand(app, args) },
    { name: "schedules", description: "This session's schedules: pause, resume, run now or delete", args: "[pause|resume|delete|run <id>]", run: schedulesCommand },
    { name: "secrets", description: "List the secrets this session holds (names only), or forget one", args: "[forget NAME]", whileBusy: true, run: secretsCommand },
    { name: "sign-in", description: "Go back to a sign-in you put off", args: "[which]", whileBusy: true, run: (app, args) => { const no = app.requests.resumeSignIn(args.trim() || undefined); if (no) app.notice(no); } },
    { name: "add-dir", description: "Allow working in another directory", args: "<path>", run: addDirCommand },
    { name: "doctor", description: "Check the installation and providers", run: doctorCommand },
    { name: "exit", aliases: ["quit", "q"], description: "Exit", whileBusy: true, noEcho: true, run: (app) => app.exit(0) },
];

function customToCommand(c: CustomCommand): Command {
    return {
        name: c.name,
        description: `${c.description} ${theme.subtle(`(${c.source})`)}`,
        args: c.argumentHint ?? (/\$ARGUMENTS|\$[1-9]/.test(c.body) ? "[args]" : undefined),
        noEcho: true,
        custom: c,
        images: true,
        run: (app, args, draft) => {
            const display = `/${c.name}${args ? " " + args : ""}`;
            // Claude Code loads the plugins itself, so it runs their commands with its own handling.
            const listed = app.cliCommands?.provider === app.model?.provider ? app.cliCommands?.names : undefined;
            if (c.source === "plugin" && runsPluginCommand(app.model?.provider, c.name, listed)) return app.startTurn(display, { draft });
            return app.startTurn(expandCommand(c.body, args), { display, kind: "command", draft });
        },
    };
}

function skillToCommand(s: Skill): Command {
    return {
        name: s.name,
        description: `${s.description} ${theme.subtle("(skill)")}`,
        args: s.argumentHint,
        noEcho: true,
        skill: s,
        images: true,
        run: (app, args, draft) => {
            const display = `/${s.name}${args ? " " + args : ""}`;
            // Claude Code and Codex run skills themselves, with their own handling (allowed-tools and the rest): they're sent the
            // /name. So is a CLI with skills of its own, one it lists (Antigravity).
            const listed = app.cliCommands?.provider === app.model?.provider ? app.cliCommands?.names : undefined;
            if (cliRunsSkill(app.model?.provider, s.name, listed)) return app.startTurn(display, { draft });
            const text = formatSkill(s, args);
            if (text === undefined) {
                app.notice(`The ${s.name} skill is gone: ${displayPath(s.file, app.cwd)} can't be read. Run /skills to read them again.`, "error");
                if (draft) app.editor.restore([draft]);
                return;
            }
            return app.startTurn(text, { display, kind: "command", draft, mentionsIn: args });
        },
    };
}

/** An MCP prompt as a command: its arguments in order, fetched when run, then sent like a typed prompt. */
function promptToCommand(p: ReturnType<App["mcp"]["promptCommands"]>[number]): Command {
    return {
        name: p.command,
        description: p.description,
        args: p.args,
        noEcho: true,
        images: true,
        mcpPrompt: true,
        run: async (app, args, draft) => {
            const display = `/${p.command}${args ? " " + args : ""}`;
            let r: Awaited<ReturnType<App["mcp"]["runPrompt"]>> | undefined;
            try {
                r = await withProgress(app, [theme.permission(bold(`Getting ${visible(p.prompt.name).text} from ${visible(p.server).text}…`))], (signal) => app.mcp.runPrompt(p.command, args, app.requests.mcpAsker(), signal));
            } catch (e) {
                app.notice(redact((e as Error).message), "error");
                if (draft) app.editor.restore([draft]);
                return;
            }
            if (!r) {
                if (draft) app.editor.restore([draft]);
                return;
            }
            // What the server wrote isn't the user's: only the arguments they typed attach files or resources.
            await app.startTurn(r.text, { display, kind: "command", draft, extra: r.images, mentionsIn: args });
        },
    };
}

/** Built-ins, then custom commands, then skills, then MCP prompts: a name the one before has is taken. */
function allCommands(app: App): Command[] {
    const names = new Set(BUILTIN.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
    const custom = app.customCommands.filter((c) => !names.has(c.name));
    for (const c of custom) names.add(c.name);
    const skills = (app.skills ?? []).filter((s) => s.userInvocable && !names.has(s.name));
    for (const sk of skills) names.add(sk.name);
    const prompts = (app.mcp?.promptCommands() ?? []).filter((p) => !names.has(p.command));
    return [...BUILTIN, ...custom.map(customToCommand), ...skills.map(skillToCommand), ...prompts.map(promptToCommand)];
}

export function commandList(app: App): Command[] {
    return allCommands(app).filter((c) => !c.hidden);
}

function findCommand(app: App, name: string): Command | undefined {
    const all = allCommands(app);
    // A bare name finds a plugin's command only when nothing else has it, the agent CLI's own commands included.
    const cli = app.cliCommands?.provider === app.model?.provider ? app.cliCommands?.names : undefined;
    const plugin = () => (cli?.has(name) ? undefined : pluginCommandFor(app.customCommands, name));
    return all.find((c) => c.name === name) ?? all.find((c) => c.aliases?.includes(name)) ?? (plugin() && customToCommand(plugin()!));
}

function parseCommand(text: string): { name: string; args: string } | undefined {
    const m = text.match(/^\/(\S+)\s*([\s\S]*)$/);
    return m ? { name: m[1]!.toLowerCase(), args: m[2]!.trim() } : undefined;
}

/** The name of the command `text` runs when that command can't take images; undefined for prompts and commands that can. */
export function commandRefusesImages(app: App, text: string): string | undefined {
    const p = text.startsWith("//") ? undefined : parseCommand(text);
    const cmd = p && findCommand(app, p.name);
    return cmd && !cmd.images ? cmd.name : undefined;
}

/**
 * Returns false when the text isn't a command and should be sent as a prompt.
 * `draft` holds the images typed with it; a command that can't use them isn't
 * run, and the draft goes back to the prompt.
 */
export async function runCommand(app: App, text: string, draft?: Draft): Promise<boolean> {
    const p = parseCommand(text);
    if (!p) return false;
    const { name, args } = p;
    let cmd = findCommand(app, name);
    if (!cmd && !name.includes("/") && !name.includes(".")) {
        // A skill added since startup.
        app.skills = sameSkills(app.skills ?? [], loadSkills(app.cwd, app.init?.trusted ?? false));
        cmd = findCommand(app, name);
    }
    if (!cmd) {
        // "/usr/bin/foo is broken" is a prompt, not a command.
        if (name.includes("/") || name.includes(".")) return false;
        // One the session's agent CLI runs itself (Claude Code's /code-review, its skills and plugins).
        // Until it has listed them (before the first turn), let Claude Code resolve the name.
        const cli = app.cliCommands?.provider === app.model?.provider ? app.cliCommands?.names : undefined;
        if (cli?.has(name) || (!cli && baseCli(app.model?.provider) === "claude-code")) return false;
        // The desktop app's side chat: not a command here, nor a message (it would join the session).
        if (name === "btw") {
            app.notice("Side chats are only in the desktop app.", "warn");
            if (draft?.attachments.size) app.editor.restore([draft]);
            return true;
        }
        app.notice(`Unknown command /${name}. Type /help to see the commands${app.skills?.length ? " and /skills for skills" : ""}.`, "error");
        if (draft?.attachments.size) app.editor.restore([draft]);
        return true;
    }
    if (draft?.attachments.size && !cmd.images) {
        app.notice(`/${cmd.name} can't take images, so it wasn't run. Remove the images to run it.`, "warn");
        app.editor.restore([draft]);
        return true;
    }
    // A command means the user is back: an idle compaction gives way to it (and to /goal, which may start or steer a turn).
    if (app.busy && (!cmd.whileBusy || cmd.name === "goal")) await app.yieldIdleCompaction?.();
    // On Claude Code and Codex, /goal is theirs: it goes to them (src/ui/app.ts nativeGoalCommand).
    if (cmd.name === "goal" && app.goals.nativeGoals()) return app.goals.nativeGoalCommand(text.trim(), args);
    // A new goal waits its turn in the queue like a prompt (with its images); the rest of /goal answers at once.
    if (app.busy && cmd.name === "goal" && parseGoalCommand(args).kind === "set") return false;
    if (app.busy && !cmd.whileBusy) {
        // Turn-starting commands queue like a prompt (by the caller); a bare /plan only switches mode, so it can't wait.
        if (cmd.custom || cmd.skill || cmd.mcpPrompt || cmd.name === "init" || cmd.name === "review" || (cmd.name === "plan" && args)) return false;
        app.notice(`/${cmd.name} isn't available while ${APP_TITLE} is working. Press esc to interrupt first.`, "warn");
        if (draft) app.editor.restore([draft]);
        return true;
    }
    if (!cmd.noEcho) app.print(["", theme.muted(`> /${name}${args ? " " + args : ""}`)]);
    try {
        await cmd.run(app, args, draft);
    } catch (e) {
        app.notice(redact((e as Error).message), "error");
    }
    app.renderLive();
    return true;
}

function helpCommand(app: App) {
    const cmds = commandList(app);
    const custom = app.customCommands.length + (app.skills?.length ?? 0);
    app.print((cols) => helpLines(app, cmds, custom, cols));
}

function helpLines(app: App, cmds: ReturnType<typeof commandList>, custom: number, cols: number): string[] {
    const lines = ["", `${theme.accent("✻")} ${bold(APP_TITLE)} ${theme.muted(`v${APP_VERSION} · a coding agent for your terminal, with any model`)}`, "", heading("Commands")];
    const w = Math.min(28, Math.max(...cmds.map((c) => width(c.name) + (c.args ? width(c.args) + 1 : 0))) + 4);
    for (const c of cmds) lines.push(truncate(`  ${padEnd(`/${c.name}${c.args ? " " + theme.subtle(c.args) : ""}`, w)}${theme.muted(c.description)}`, cols - 1));
    if (!custom) lines.push(theme.subtle(`  Add your own: markdown files in ${displayPath(paths.userCommands(), app.cwd)}/ or .cavvy/commands/, or skills (<name>/SKILL.md) in ${displayPath(join(paths.home(), "skills"), app.cwd)}/ or .cavvy/skills/`));
    lines.push(
        "",
        heading("Input"),
        `  ${theme.bashMode("!")} run a shell command    ${theme.memoryMode("#")} save a memory    ${bold("@")} attach a file    ${bold("$")} skills    ${bold("/")} commands    ${bold("\\⏎")} or ${bold("shift+⏎")} newline`,
        "",
        heading("Keys"),
        ...keyHelp(app, cols),
        "",
        heading("Permission modes"),
        ...PERMISSION_MODES.map((m) => `  ${padEnd(MODE_COLOR[m](MODE_INFO[m].label), 22)}${theme.muted(truncate(MODE_INFO[m].description, cols - 26))}`),
    );
    return lines;
}
