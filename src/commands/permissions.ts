// What runs without asking: rules, the mode, trust in a folder, and folders added to it.

import { existsSync, statSync } from "fs";
import { resolve } from "path";
import { APP_TITLE } from "../config/paths";
import { type SettingsScope, addPermissionRule, loadScope, removePermissionRule, settingsPath, updateSettings } from "../config/settings";
import { trustFolder, trustedByUser } from "../config/trust";
import { MODE_INFO, PERMISSION_MODES, type PermissionMode, parseMode } from "../permissions/modes";
import { parseRule } from "../permissions/rules";
import { bold, theme } from "../ui/ansi";
import type { App } from "../ui/app";
import type { SelectItem } from "../ui/components";
import { InputDialog, SelectDialog } from "../ui/dialogs";
import { MODE_COLOR } from "../ui/mode-colors";
import { displayPath, expandPath } from "../util/files";
import { redact } from "../util/redact";
import { confirm, scopeLabel } from "./shared";

export const RULE_HELP = [
    theme.muted("Rule syntax:"),
    theme.muted(`  ${bold("Bash(npm test:*)")}  commands starting with "npm test"    ${bold("Bash(git status)")}  exact command`),
    theme.muted(`  ${bold("Edit(src/**)")}  edits under src/    ${bold("Read(~/.config/**)")}  reads outside the project`),
    theme.muted(`  ${bold("WebFetch(domain:docs.python.org)")}    ${bold("mcp__github")}  every tool of an MCP server    ${bold("Bash")}  the whole tool`),
];

export async function permissionsCommand(app: App) {
    for (;;) {
        type V = { action: "add" } | { action: "remove"; scope: SettingsScope | "session"; rule: string } | { action: "mode" };
        const items: SelectItem<V>[] = [
            { label: theme.success("+ Add a rule…"), value: { action: "add" } },
            { label: `Mode: ${MODE_COLOR[app.mode](MODE_INFO[app.mode].label)}`, value: { action: "mode" }, description: "change the permission mode" },
        ];
        for (const list of ["deny", "ask", "allow"] as const) {
            for (const scope of ["local", "project", "user"] as SettingsScope[]) {
                const s = loadScope(scope, app.cwd);
                for (const rule of s.permissions?.[list] ?? []) {
                    const color = list === "deny" ? theme.error : list === "ask" ? theme.warning : theme.success;
                    items.push({ label: `${color(list.padEnd(5))} ${rule}`, value: { action: "remove", scope, rule }, detail: scope, group: `${list[0]!.toUpperCase()}${list.slice(1)} rules` });
                }
            }
        }
        for (const rule of app.checker.sessionAllow) items.push({ label: `${theme.success("allow")} ${rule}`, value: { action: "remove", scope: "session", rule }, detail: "this session", group: "Allow rules" });
        if (!app.init.trusted && existsSync(settingsPath("project", app.cwd))) items.push({ label: theme.warning("Project settings are ignored until you trust this folder (only its deny/ask rules apply)."), value: { action: "mode" }, disabled: true });
        const d = new SelectDialog<V>({
            title: "Permissions",
            header: [theme.muted("Deny rules always win, then ask, then allow. Select a rule to remove it."), ...RULE_HELP],
            items,
            searchable: false,
            numbers: false,
            maxRows: 16,
        });
        const v = (await app.requests.showDialog(d)) as V | undefined;
        if (!v) return;
        if (v.action === "mode") {
            await modeCommand(app, "");
            continue;
        }
        if (v.action === "remove") {
            if (!(await confirm(app, `Remove rule ${v.rule}?`, [theme.muted(`from ${v.scope === "session" ? "this session" : scopeLabel(v.scope, app.cwd)}`)]))) continue;
            if (v.scope === "session") app.checker.forgetForSession(v.rule);
            else removePermissionRule(v.scope, app.cwd, v.rule);
            app.reloadSettings();
            continue;
        }
        const list = (await app.requests.showDialog(
            new SelectDialog<"allow" | "ask" | "deny">({
                title: "Rule type",
                items: [
                    { label: theme.success("Allow"), value: "allow", description: "run without asking" },
                    { label: theme.warning("Ask"), value: "ask", description: "always ask, even in accept-edits/auto modes" },
                    { label: theme.error("Deny"), value: "deny", description: "never allow, in every mode" },
                ],
                numbers: true,
            }),
        )) as "allow" | "ask" | "deny" | undefined;
        if (!list) continue;
        const rule = await app.requests.showDialog(
            new InputDialog({
                title: `New ${list} rule`,
                header: RULE_HELP,
                placeholder: "Bash(npm run test:*)",
                validate: (r) => {
                    const t = r.trim();
                    if (!t) return "Enter a rule.";
                    if (!/^[A-Za-z_][A-Za-z0-9_]*(\(.*\))?$/.test(t)) return 'Rules look like Tool or Tool(specifier), e.g. "Bash(git diff:*)".';
                    try {
                        parseRule(t);
                    } catch (e) {
                        return (e as Error).message;
                    }
                    return undefined;
                },
            }),
        );
        if (!rule) continue;
        const scope = (await app.requests.showDialog(
            new SelectDialog<SettingsScope>({
                title: "Save the rule where?",
                items: [
                    { label: "This project, just me", value: "local", description: displayPath(settingsPath("local", app.cwd), app.cwd) },
                    { label: "This project, shared", value: "project", description: displayPath(settingsPath("project", app.cwd), app.cwd) },
                    { label: "All my projects", value: "user", description: displayPath(settingsPath("user", app.cwd), app.cwd) },
                ],
                numbers: true,
            }),
        )) as SettingsScope | undefined;
        if (!scope) continue;
        addPermissionRule(scope, app.cwd, list, rule.trim());
        app.reloadSettings();
        app.print(["", `${theme.success("✔")} Added ${list} rule ${bold(rule.trim())} to ${scopeLabel(scope, app.cwd)}`]);
    }
}

export async function modeCommand(app: App, args: string) {
    const allowBypass = app.bypassAllowed();
    let mode: PermissionMode | undefined;
    if (args) {
        mode = parseMode(args);
        if (!mode) {
            app.notice(`Unknown mode "${args}". Modes: manual, acceptEdits, plan, auto, bypass.`, "error");
            return;
        }
    } else {
        mode = (await app.requests.showDialog(
            new SelectDialog<PermissionMode>({
                title: "Permission mode",
                header: [theme.muted("shift+tab cycles through these from the prompt.")],
                items: PERMISSION_MODES.map((m) => ({
                    label: MODE_COLOR[m](MODE_INFO[m].label),
                    value: m,
                    description: m === "bypassPermissions" && !allowBypass ? "start with --dangerously-skip-permissions to enable" : MODE_INFO[m].description,
                    disabled: m === "bypassPermissions" && !allowBypass,
                })),
                initial: PERMISSION_MODES.indexOf(app.mode),
                current: (v) => v === app.mode,
                numbers: true,
            }),
        )) as PermissionMode | undefined;
        if (!mode) return;
    }
    if (!app.setMode(mode)) return;
    app.print(["", `${MODE_COLOR[mode](MODE_INFO[mode].symbol || "●")} ${bold(MODE_INFO[mode].label)} ${theme.muted(MODE_INFO[mode].description)}`]);
}

/**
 * A folder trusted for this session only (it had nothing to protect at
 * startup) isn't trusted by the user: approving its .mcp.json servers asks
 * for that first.
 */
export async function trustForApproval(app: App): Promise<boolean> {
    if (trustedByUser(app.cwd)) return true;
    const header = [
        theme.warning("You haven't trusted this folder yourself: Cavvy trusted it for this session only, because it had nothing to protect when it was opened."),
        theme.muted(app.cwd),
        "",
        theme.muted("Its settings, hooks and memory files already apply this session. Trusting it is saved, and lets you approve its .mcp.json servers."),
    ];
    if (!(await confirm(app, "Trust this folder first?", header, "Trust this folder", "Cancel"))) return false;
    try {
        trustFolder(app.cwd);
    } catch (e) {
        app.notice(redact((e as Error).message), "warn");
    }
    return trustedByUser(app.cwd);
}

/** /trust: trust the folder yourself, which a folder trusted for this session only (nothing to protect when opened) isn't. */
export async function trustCommand(app: App) {
    if (trustedByUser(app.cwd)) return app.notice(`You've trusted ${app.cwd}.`);
    const header = [
        theme.muted(app.cwd),
        "",
        theme.muted("Trusting it is saved. It lets you approve its .mcp.json servers, and turns on diagnostics after edits: language servers run the project's own code (its TypeScript, build scripts)."),
    ];
    if (!(await confirm(app, "Trust this folder?", header, "Trust this folder", "Cancel"))) return;
    try {
        trustFolder(app.cwd);
    } catch (e) {
        return app.notice(redact((e as Error).message), "warn");
    }
    const late = app.projectTrusted();
    app.notice(`Trusted ${app.cwd}.${late ? " Its settings, language servers, commands and skills apply now; its MCP servers load when you next start here." : ""}`);
}

export async function addDirCommand(app: App, args: string) {
    if (!args) {
        app.notice("Usage: /add-dir <path>", "error");
        return;
    }
    const dir = resolve(expandPath(args.trim(), app.cwd));
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
        app.notice(`${dir} is not a directory.`, "error");
        return;
    }
    (app.init.addDirs ??= []).push(dir);
    app.reloadSettings();
    const remember = await confirm(app, `Added ${dir} for this session. Remember it for this project?`, [], "Yes, save to local settings", "No, just this session");
    if (remember) updateSettings("local", app.cwd, (s) => ((s.permissions ??= {}).additionalDirectories = [...new Set([...(s.permissions?.additionalDirectories ?? []), dir])]));
    app.agent?.addReminder(`The user added ${dir} as an additional working directory; you may read and edit files there.`);
    app.notice(`${APP_TITLE} can now read and edit files in ${dir}`);
    void app.agent?.hooks.run("DirectoryAdded", { directory: dir, source: "slash_command" });
}
