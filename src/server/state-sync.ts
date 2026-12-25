// Settings, plugins and sign-ins brought here from another of the user's machines, one change at a time, and the plugins changed here.
import { runPluginCli } from "../plugins/cli";
import { str, optStr } from "./rpc/args";
import { RpcError } from "../util/rpc-error";
import type { Wire } from "../util/wire";
import { forgetSyncedState } from "../servers/sync-merge";
import { forgetSyncedFiles } from "../servers/sync";
import { forgetClient, type ProviderListing } from "../providers/models";
import { allProviders } from "../providers/registry";
import { forgetCachedKeys } from "../auth/credentials";
import { withPluginCommands } from "../plugins/native";
import { pluginServerMatch } from "../plugins/loader";
import type { ApplyStateResult } from "../servers/sync-state";
import { listPlugins } from "../plugins/install";
import { isTrusted } from "../config/trust";
import { homedir } from "os";
import { resolve } from "path";
import type { PluginsInfo, PluginActionParams } from "./protocol";
import type { ServerEvent } from "./protocol/events";
import type { Runtime } from "./runtime";
import type { Workspace } from "./workspace";

/** What it needs of the engine. */
export interface StateSyncHost {
    broadcast(ev: ServerEvent): void;
    readonly cliCommandNames: Map<string, Set<string>>;
    refreshListings(force?: boolean, ids?: string[]): Promise<ProviderListing[]>;
    reloadSettings(): void;
    readonly runtimes: Map<string, Runtime>;
    readonly workspaces: Map<string, Workspace>;
}

export class StateSync {
    constructor(private readonly host: StateSyncHost) {}

    pluginsInfo(cwd?: string): PluginsInfo {
        const dir = cwd ? resolve(cwd) : homedir();
        const trusted = cwd ? isTrusted(dir) : false;
        return { ...listPlugins(dir, trusted), cwd: cwd ? dir : undefined, trusted };
    }

    /** Plugin changes run one at a time: two updates of one marketplace mustn't swap its folder at once. */
    private pluginQueue: Promise<unknown> = Promise.resolve();

    /** Incoming sync applies run one at a time so concurrent RPCs cannot race ownership records or plugin installs. */
    private syncQueue: Promise<unknown> = Promise.resolve();

    /**
     * Applies synced state (sync-merge.ts) after what's applied before it, and reloads what it changed: settings and
     * MCP servers, plugins' commands, providers' clients and keys. Undefined from `apply`: nothing was.
     */
    takeState(apply: () => Promise<ApplyStateResult | undefined>): Promise<ApplyStateResult | undefined> {
        return this.enqueueSync(async () => {
            const run = this.pluginQueue.then(apply, apply);
            this.pluginQueue = run.catch(() => undefined);
            let r: ApplyStateResult | undefined;
            let nothing = false;
            try {
                r = await run;
                nothing = r === undefined;
                return r;
            } finally {
                // Reload even if applyStateSync threw after writing settings/providers so open sessions never stay stale.
                // Nothing to apply (a computer forgotten that had sent nothing): nothing to reload.
                if (!nothing && (!r || r.settingsChanged || r.pluginsChanged)) {
                    const restart = r?.restartedPlugins?.length ? pluginServerMatch(r.restartedPlugins) : undefined;
                    this.host.reloadSettings();
                    await Promise.all(
                        [...this.host.workspaces.values()].map((ws) =>
                            ws.mcp
                                .sync()
                                .then(() => restart && ws.mcp.restartWhere(restart))
                                .catch(() => undefined),
                        ),
                    );
                    for (const [key, names] of this.host.cliCommandNames) {
                        const ws = this.host.workspaces.get(key.slice(key.indexOf(":") + 1));
                        if (ws) this.host.cliCommandNames.set(key, withPluginCommands(names, ws.commands));
                    }
                }
                if (!nothing && (!r || r.providersChanged || r.keysChanged || r.accountsAdded)) {
                    forgetCachedKeys();
                    const ids = r ? r.changedProviders : allProviders().map((pr) => pr.id);
                    for (const id of ids) forgetClient(id);
                    for (const rt of this.host.runtimes.values()) rt.classifier.clearCache();
                    await this.host.refreshListings(true);
                    for (const id of ids) {
                        await Promise.all([...this.host.runtimes.values()].map((rt) => rt.models.keyChanged(id).catch(() => undefined)));
                    }
                    this.host.broadcast({ type: "models.changed" });
                }
            }
        });
    }

    /** A computer signed out of this server for good (host.ts): what only it synced is let go, and the others' applied again. */
    async forgetSyncedMachine(id: string): Promise<void> {
        await this.takeState(async () => {
            forgetSyncedFiles(id);
            return forgetSyncedState(id);
        });
    }

    enqueueSync<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.syncQueue.then(fn, fn);
        this.syncQueue = next.catch(() => undefined);
        return next;
    }

    pluginAction(p: Wire<PluginActionParams>): Promise<PluginsInfo & { message: string }> {
        const run = this.pluginQueue.then(() => this.runPluginAction(p));
        this.pluginQueue = run.catch(() => undefined);
        return run;
    }

    private async runPluginAction(p: Wire<PluginActionParams>): Promise<PluginsInfo & { message: string }> {
        const cwd = typeof p.cwd === "string" && p.cwd ? resolve(p.cwd) : undefined;
        const dir = cwd ?? homedir();
        const trusted = cwd ? isTrusted(dir) : false;
        const scope = "scope" in p && p.scope !== undefined ? p.scope : undefined;
        if (scope !== undefined && scope !== "user" && scope !== "project" && scope !== "local") throw new RpcError("scope must be user, project or local", "invalid");
        if (scope && scope !== "user" && !cwd) throw new RpcError(`Open a project to use the ${scope} scope.`, "invalid");
        let argv: string[];
        switch (p.action) {
            case "install":
                argv = ["install", str(p.id, "id"), "--scope", scope ?? "user"];
                break;
            case "uninstall":
            case "enable":
            case "disable":
                argv = [p.action, str(p.id, "id"), ...(scope ? ["--scope", scope] : [])];
                break;
            case "update":
                argv = ["update", optStr(p.id) ?? "--all"];
                break;
            case "marketplaceAdd":
                argv = ["marketplace", "add", str(p.source, "source")];
                break;
            case "marketplaceRemove":
                argv = ["marketplace", "remove", str(p.name, "name")];
                break;
            case "marketplaceUpdate":
                argv = ["marketplace", "update", str(p.name, "name")];
                break;
            default:
                throw new RpcError(`Unknown plugin action ${String((p as { action?: unknown }).action)}`, "invalid");
        }
        const r = await runPluginCli(argv, dir, trusted);
        if (r.changed) {
            // Plugins change settings, commands and servers in every open folder.
            const restart = pluginServerMatch(r.restart);
            for (const ws of this.host.workspaces.values()) {
                ws.reload();
                void ws.mcp
                    .sync()
                    .then(() => restart && ws.mcp.restartWhere(restart))
                    .catch(() => undefined);
            }
            // What Claude Code listed predates the change: it runs the plugins' commands now enabled too.
            for (const [key, names] of this.host.cliCommandNames) {
                const ws = this.host.workspaces.get(key.slice(key.indexOf(":") + 1));
                if (ws) this.host.cliCommandNames.set(key, withPluginCommands(names, ws.commands));
            }
        }
        const message = r.lines.map((l) => l.trim()).filter(Boolean).join("\n");
        if (!r.ok) throw new RpcError(message || "That didn't work.", "plugin");
        return { ...this.pluginsInfo(cwd), message };
    }
}
