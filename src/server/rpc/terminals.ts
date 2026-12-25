import type { TerminalsMethods } from "../protocol";
import { str, expandHome, text, fields } from "./args";
import { ACCOUNT_PROVIDERS, account, holdLogin, validAccountId } from "../../providers/accounts";
import { loginCommand } from "../../backends/account-login";
import { deleteScript, findScript, findSetupScript, listScripts, markUsed, reorderScripts, saveScript } from "../scripts";
import { checkGrant, setupTrusted } from "../setup";
import { RpcError } from "../../util/rpc-error";
import { resolve } from "path";
import { homedir } from "os";
import { readAgentConfig } from "../../providers/registry";
import { agentCli } from "../../backends/defs";
import { mainCheckoutOf } from "../../git/worktrees";
import { childEnv } from "../../util/env";
import { cleanTitle } from "../runtime";
import type { HandlersFor } from "./handler";

export const terminals = {
    async "terminal.open"(engine, client, p) {
        if (!engine.clients.has(client)) throw new RpcError("Disconnected", "disconnected");
        if (p.login !== undefined) {
            const login = fields(p.login);
            if (!login) throw new RpcError("Invalid login selector", "invalid");
            const provider = str(login.provider, "provider");
            const accountId = str(login.accountId, "accountId");
            // On one of the user's servers: the CLI's sign-in there has this terminal, over SSH, as `cavvy servers login` gives it.
            // Its install, as the CLI's own installer has it (never a command the window sends).
            const install = login.install === true;
            const installCommand = install ? agentCli(provider)?.cli.installCommand : undefined;
            if (install && !installCommand) throw new RpcError("That can't be installed from here.", "unsupported");
            if (login.server !== undefined) {
                if (engine.o.away) throw new RpcError("A server's sign-in is started from your own machine.", "unsupported");
                const def = agentCli(provider);
                if (!def || !validAccountId(accountId)) throw new RpcError("Invalid login selector", "invalid");
                const [{ requireServer }, { remoteSh, sshCommandArgv }, { LOGIN }] = await Promise.all([import("../../servers/store"), import("../../servers/ssh"), import("../../servers/remote")]);
                const entry = requireServer(str(login.server, "server"));
                const script = installCommand ? remoteSh(installCommand) : remoteSh(LOGIN, [def.id, accountId === "default" ? "" : accountId]);
                const argv = sshCommandArgv(entry, script, { tty: true });
                const name = typeof login.name === "string" ? cleanTitle(login.name) || def.name : def.name;
                return engine.terminals.open(client, str(p.id, "id"), homedir(), p.cols, p.rows, { command: { argv, env: childEnv() }, login: { provider, accountId, name, server: entry.name, ...(install ? { install } : {}) } });
            }
            if (installCommand) {
                const name = typeof login.name === "string" ? cleanTitle(login.name) || provider : provider;
                const onExit = () => void engine.refreshListings(true).then(() => engine.broadcast({ type: "models.changed" })).catch(() => undefined);
                return engine.terminals.open(client, str(p.id, "id"), homedir(), p.cols, p.rows, { command: { argv: ["/bin/sh", "-c", installCommand], env: childEnv() }, login: { provider, accountId, name, install }, onExit });
            }
            // Seen by removals in other Cavvy processes too, until the login process exits. A CLI without
            // accounts (OpenCode, Grok, Antigravity) signs in its one, which nothing removes.
            const managed = (ACCOUNT_PROVIDERS as readonly string[]).includes(provider);
            if (!managed && (!agentCli(provider) || accountId !== "default")) throw new RpcError("Invalid login selector", "invalid");
            const release = managed ? holdLogin(provider, accountId) : () => {};
            try {
                const command = loginCommand(provider, accountId, { away: engine.o.away || client.far });
                const name = managed ? account(provider, accountId).name : agentCli(provider)!.name;
                return engine.terminals.open(client, str(p.id, "id"), homedir(), p.cols, p.rows, { command, login: { provider, accountId, name }, onExit: () => {
                        release();
                        // Signed in to a CLI that isn't turned on (Settings' "Add a subscription"): it is now, as a server's sign-in does.
                        // Not one left on its free models (OpenCode): its terminal was closed without a sign-in.
                        void engine.plans.accountsList(provider, true)
                            .then(async (accounts) => {
                                const a = accounts.find((a) => a.id === accountId);
                                if (!readAgentConfig(provider) && a?.signedIn === true && !a.free) await engine.keys.connectCli(provider).catch(() => undefined);
                            })
                            .then(() => engine.refreshListings(true))
                            .then(() => engine.broadcast({ type: "models.changed" }))
                            .catch(() => undefined);
                    } });
            } catch (e) {
                release();
                throw e;
            }
        }
        // A sign-in card's "Open in terminal": the command it shows, typed for the user to run (never run for them).
        if (p.signIn !== undefined) {
            const signIn = fields(p.signIn);
            if (!signIn) throw new RpcError("Invalid sign-in", "invalid");
            const input = engine.runtimes.get(str(signIn.session, "session"))?.signInTyped(str(signIn.interaction, "interaction"));
            return engine.terminals.open(client, str(p.id, "id"), str(p.cwd, "cwd"), p.cols, p.rows, { ...(input ? { input } : {}), far: client.far });
        }
        // Typed at a phone: what a command would open in the browser here, it prints.
        return engine.terminals.open(client, str(p.id, "id"), str(p.cwd, "cwd"), p.cols, p.rows, { far: client.far });
    },
    async "terminal.write"(engine, client, p) {
        engine.terminals.write(client, str(p.id, "id"), str(p.data, "data"));
        return null;
    },
    async "terminal.ack"(engine, client, p) {
        engine.terminals.ack(client, str(p.id, "id"), p.chars);
        return null;
    },
    async "terminal.resize"(engine, client, p) {
        engine.terminals.resize(client, str(p.id, "id"), p.cols, p.rows);
        return null;
    },
    async "terminal.close"(engine, client, p) {
        const id = str(p.id, "id");
        const pending = engine.openingTerminals.get(id);
        const cancelled = pending?.window === (client.window ?? client);
        if (cancelled) pending!.cancelled = true;
        try { engine.terminals.close(client, id); }
        catch (e) {
            if (!cancelled || !(e instanceof RpcError && e.code === "terminal_not_open")) throw e;
        }
        return null;
    },
    async "terminal.arm"(engine, client, p) {
        engine.terminals.arm(client, str(p.id, "id"));
        return null;
    },
    async "terminal.list"(engine, client, p) {
        return engine.terminals.list(client);
    },
    async "terminal.attach"(engine, client, p) {
        if (!engine.clients.has(client)) throw new RpcError("Disconnected", "disconnected");
        return engine.terminals.attach(client, str(p.id, "id"), p.have);
    },
    async "scripts.list"(engine, client, p) {
        return await listScripts(p.cwd);
    },
    async "scripts.save"(engine, client, p) {
        const { project, script } = await saveScript(p.cwd, { id: p.id, name: p.name, command: p.command, icon: p.icon, runOnWorktreeCreate: p.runOnWorktreeCreate });
        engine.broadcast({ type: "scripts.changed", project });
        return script;
    },
    async "scripts.delete"(engine, client, p) {
        const { project } = await deleteScript(p.cwd, p.id);
        engine.broadcast({ type: "scripts.changed", project });
        return null;
    },
    async "scripts.reorder"(engine, client, p) {
        const list = await reorderScripts(p.cwd, p.ids);
        engine.broadcast({ type: "scripts.changed", project: list.project });
        return list;
    },
    async "scripts.run"(engine, client, p) {
        // Only ever from a click in the GUI: the stored command, typed into a terminal the window can see and stop.
        // Or, with `setup`, the setup script, once, in the worktree this window just created (see setup.ts).
        if (!engine.clients.has(client)) throw new RpcError("Disconnected", "disconnected");
        const grant = p.setup === undefined ? undefined : engine.setups.take(client, p.setup);
        const id = str(p.id, "id");
        if (!/^[a-zA-Z0-9-]{1,80}$/.test(id) || engine.openingTerminals.has(id)) throw new RpcError("Invalid or duplicate terminal id", "invalid");
        const pending = { window: client.window ?? client, cancelled: false };
        engine.openingTerminals.set(id, pending);
        try {
            const cwd = str(p.cwd, "cwd");
            const found = await findScript(cwd, p.script);
            const { project, script } = found;
            // A close from the reloaded window also cancels this old connection's pending lookup.
            if (pending.cancelled) throw new RpcError("That terminal was closed", "terminal_not_open");
            if (!engine.clients.has(client)) throw new RpcError("Disconnected", "disconnected");
            if (grant) checkGrant(grant, cwd, found);
            const opened = engine.terminals.open(client, id, grant ? grant.path : cwd, p.cols, p.rows, { input: `${script.command}\r`, script: { id: script.id, name: script.name } });
            // A setup run must not change the header button's last-used script.
            if (!grant) void markUsed(project, script.id).then(() => engine.broadcast({ type: "scripts.changed", project }), () => undefined);
            return { ...opened, script };
        } finally { engine.openingTerminals.delete(id); }
    },
    async "scripts.setupInfo"(engine, client, p) {
        if (typeof p.cwd !== "string") throw new RpcError("cwd must be a string", "invalid");
        const cwd = resolve(expandHome(text(p.cwd, "cwd", 4096)));
        const main = mainCheckoutOf(cwd);
        const { script } = await findSetupScript(cwd);
        return { main, ...(script ? { script } : {}), trusted: setupTrusted(main, main) };
    },
} satisfies HandlersFor<keyof TerminalsMethods>;
