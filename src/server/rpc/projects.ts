import type { ProjectsMethods } from "../protocol";
import { MAX_GUESTS } from "../guests";
import { updateStore } from "../gui-store";
import { str, text, optStr, browserCall, expandHome, optText, fields, flag } from "./args";
import { RpcError } from "../../util/rpc-error";
import { resolve } from "path";
import { cavvyHome } from "../../config/paths";
import { isTrusted } from "../../config/trust";
import { loadCustomCommands, pluginCommandFor } from "../../agent/custom-commands";
import { baseCli } from "../../backends/defs";
import { createWorktreeWithHooks, listWorktrees } from "../../git/worktrees";
import { parseRunRequest, startRun } from "../runs";
import { Runtime } from "../runtime";
import { listCliProjects } from "../cli-sessions";
import { SCRIPT_LIMITS, type CreateWorktreeParams } from "../protocol";
import { validImage } from "../attachments";
import type { HandlersFor } from "./handler";

/** Commands about the session they're sent in: the new-session screen doesn't offer or take them (commands.list). */
const SESSION_COMMANDS = new Set(["compact", "rewind", "fork", "mcp", "tasks", "rename", "export", "schedules"]);

export const projects = {
    async "projects.suggestBranch"(engine, client, p) {
        return engine.suggestBranch(str(p.path, "path"), text(p.text, "text", 20_000));
    },
    async "projects.recent"(engine, client, p) {
        return engine.recentProjects();
    },
    async "projects.browser"(engine, client, p) {
        return engine.browsers.projectBrowser(client, str(p.cwd, "cwd"), optStr(p.server));
    },
    async "projects.browserMove"(engine, client, p) {
        const sessionId = str(p.sessionId, "sessionId");
        const project = engine.browsers.projectBrowsers.get(client);
        const from = project?.browser.state();
        if (!project || !from?.tabs.length) return null;
        const urls = from.tabs.map((t) => t.url);
        const active = Math.max(0, from.tabs.findIndex((t) => t.id === from.active));
        let rt: Runtime;
        if (project.server !== undefined) {
            // A server's session: the session here that lends it this machine's browser, as offers.moveBrowser opens one.
            if (!/^[\w.-]{1,120}$/.test(sessionId)) throw new RpcError("That isn't a session's id.", "invalid");
            await engine.lendingFolder(client, project.server);
            if (!client.machine) (client.lentShown ??= new Set()).add(`${project.server}\0${sessionId}`);
            const opening = engine.lending.guestFor(project.server, { id: sessionId, title: optStr(p.title) ?? "" });
            if (!opening) throw new RpcError(`This Mac's browser is already in use by ${MAX_GUESTS} sessions on ${project.server}.`, "busy");
            rt = await opening;
            engine.lending.guestTouched(rt);
        } else rt = engine.runtime(sessionId);
        // All of them or none (openTabs): refused, they stay where they are.
        await browserCall(() => rt.browser.openTabs(urls, active));
        if (engine.browsers.projectBrowsers.get(client) === project) engine.browsers.projectBrowsers.delete(client);
        void project.browser.dispose();
        if (project.server !== undefined) engine.lending.lentChanged(rt);
        return { state: rt.browser.state(), ...(project.server !== undefined ? { id: rt.id } : {}) };
    },
    async "projects.inspect"(engine, client, p) {
        const info = engine.inspectProject(str(p.path, "path"), true);
        if (p.home === true) client.homeProject = info.exists ? info.path : undefined;
        return info;
    },
    async "projects.suggested"(engine, client, p) {
        // On a server there's no terminal history of the user's to offer.
        return engine.o.away ? [] : listCliProjects({ skip: [cavvyHome()] });
    },
    async "projects.worktrees"(engine, client, p) {
        return listWorktrees(resolve(expandHome(text(p.path, "path", 4096))));
    },
    async "projects.createWorktree"(engine, client, p) {
        if (p.setup !== undefined && typeof p.setup !== "boolean") throw new RpcError("setup must be true or false", "invalid");
        // Copy the client's accepted preview before checkout yields; never select a replacement later.
        let preview: CreateWorktreeParams["setupScript"];
        if (p.setup === true && p.setupScript !== undefined) {
            const s = fields(p.setupScript);
            if (!s || Array.isArray(s) || typeof s.id !== "string" || typeof s.command !== "string") {
                throw new RpcError("setupScript must contain the previewed id and command", "invalid");
            }
            preview = { id: text(s.id, "setupScript.id", 64), command: text(s.command, "setupScript.command", SCRIPT_LIMITS.command) };
        }
        const made = await createWorktreeWithHooks(
            {
                path: resolve(expandHome(text(p.path, "path", 4096))),
                branch: text(p.branch, "branch", 200),
                base: optText(p.base, "base", 200),
                folder: optText(p.folder, "folder", 255),
                location: optText(p.location, "location", 4096),
            },
            engine.o.log,
        );
        // The commit is for plan handoffs on the server; the wire result stays CreateWorktreeResult.
        const wire = { path: made.path, branch: made.branch };
        // The worktree is there whatever its setup does: only asked for, by this request, may it run.
        return p.setup === true ? { ...wire, ...(await engine.grantSetup(client, made.path, preview)) } : wire;
    },
    async "projects.removeWorktree"(engine, client, p) {
        return engine.removeWorktree(resolve(expandHome(text(p.path, "path", 4096))), text(p.worktree, "worktree", 4096), optText(p.deleteIgnored, "deleteIgnored", 128));
    },
    async "runs.start"(engine, client, p) {
        return await startRun(engine.runHost(), parseRunRequest(p, { validImage, resolvePath: (path) => resolve(expandHome(path)) }));
    },
    async "projects.trust"(engine, client, p) {
        return engine.trustProject(str(p.path, "path"), flag(p.trust, "trust"));
    },
    async "projects.remember"(engine, client, p) {
        const info = engine.inspectProject(str(p.path, "path"));
        if (info.exists) engine.remember(info.path);
        return info;
    },
    async "projects.forget"(engine, client, p) {
        const path = resolve(str(p.path, "path"));
        updateStore((s) => (s.recent = (s.recent ?? []).filter((r) => r.path !== path)));
        return null;
    },
    async "commands.list"(engine, client, p) {
        const cwd = resolve(expandHome(str(p.cwd, "cwd")));
        const command = optStr(p.command);
        // As a first message it would do nothing: said before a session is made for it.
        if (command && SESSION_COMMANDS.has(command)) throw new RpcError(`/${command} needs an open session`, "unknown_command");
        const provider = optStr(p.provider) ?? await engine.commandProvider(cwd);
        const commands = engine.commandsFor(cwd, provider);
        // An uninitialized Claude Code workspace resolves its own skills, just as session.send does.
        // A bare /name may be a plugin's command (/plugin:name) when only one plugin has it.
        const plugin = () => pluginCommandFor(engine.workspaces.get(cwd)?.commands ?? loadCustomCommands(cwd, isTrusted(cwd)), command!);
        if (command && !commands.some((c) => c.name === command) && !(baseCli(provider) === "claude-code" && engine.cliCommands(provider, cwd) === undefined) && !plugin()) {
            throw new RpcError(`Unknown command /${command}`, "unknown_command");
        }
        return p.home ? commands.filter((c) => !SESSION_COMMANDS.has(c.name)) : commands;
    },
} satisfies HandlersFor<keyof ProjectsMethods>;
