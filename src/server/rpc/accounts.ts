import type { AccountsMethods } from "../protocol";
import { signInAction } from "../../agent/sign-ins";
import { str, optStr } from "./args";
import { installState, startInstall } from "../../servers/sync-install";
import { addAccount, removeAccount, renameAccount, setDefaultAccount } from "../../providers/accounts";
import { planLimitKey } from "../protocol";
import { RpcError } from "../../util/rpc-error";
import { forgetClient } from "../../providers/models";
import { getProvider, readAgentConfig } from "../../providers/registry";
import { saveAgentEnv, turnOffAgent } from "../../providers/agent-env";
import { addInstance, removeInstance, updateInstance } from "../../providers/instances";
import { findCli } from "../../backends/cli";
import { agentCli, baseCli } from "../../backends/defs";
import { getKey, removeKey } from "../../auth/credentials";
import { redact } from "../../util/redact";
import type { HandlersFor } from "./handler";

export const accounts = {
    async "models.list"(engine, client, p) {
        if (p.refresh) await engine.refreshListings(true);
        else if (!engine.listed) await engine.firstListings();
        return engine.modelsList();
    },
    async "accounts.list"(engine, client, p) {
        return engine.plans.accountsList(str(p.provider, "provider"), p.refresh === true);
    },
    async "accounts.add"(engine, client, p) {
        const provider = str(p.provider, "provider");
        // An account only selects a CLI's folder (#375): what's running goes on as it is.
        const added = addAccount(provider, { id: str(p.id, "id"), name: str(p.name, "name"), folder: p.folder === undefined ? undefined : str(p.folder, "folder") }, engine.accountProjects());
        forgetClient(provider);
        await engine.refreshListings(true);
        engine.broadcast({ type: "models.changed" });
        engine.machines.serverLinks?.resyncAll();
        return added;
    },
    async "accounts.rename"(engine, client, p) {
        renameAccount(str(p.provider, "provider"), str(p.id, "id"), str(p.name, "name"));
        engine.broadcast({ type: "models.changed" });
        engine.machines.serverLinks?.resyncAll();
        return null;
    },
    async "accounts.setDefault"(engine, client, p) {
        setDefaultAccount(str(p.provider, "provider"), str(p.id, "id"));
        await engine.refreshListings(true);
        engine.broadcast({ type: "models.changed" });
        engine.machines.serverLinks?.resyncAll();
        return null;
    },
    async "accounts.remove"(engine, client, p) {
        const provider = str(p.provider, "provider");
        const id = str(p.id, "id");
        const idle = [...engine.runtimes.values()].filter((rt) => rt.compactingWhileIdle && rt.session.accountId(provider) === id);
        if (idle.length) await Promise.all(idle.map((rt) => rt.yieldIdleCompaction()));
        for (const rt of engine.runtimes.values()) {
            if ((rt.busy && rt.session.accountId(provider) === id) || rt.agent?.subagents.childUsesAccount(provider, id)) throw new RpcError("Stop the account's running turn and CLI background tasks before removing it", "busy");
        }
        // A login still running would sign in to a folder no longer registered, nor protected once it was the last.
        // Checked with no await before the removal, so a login can't start in between.
        if (engine.terminals.signingIn(provider, id)) throw new RpcError("Close the account's sign-in terminal before removing it", "busy");
        removeAccount(provider, id, str(p.confirmedFolder, "confirmedFolder"), engine.accountProjects());
        engine.plans.accountStatus.delete(`${provider}:${id}`);
        engine.plans.forgetLimitChecks(provider, id);
        engine.plans.limits.delete(planLimitKey(provider, id));
        engine.plans.saveLimits();
        engine.broadcast({ type: "limits", limits: { provider, accountId: id, windows: [], reached: false, at: Date.now() } });
        engine.broadcast({ type: "models.changed" });
        return null;
    },
    async "providers.list"(engine, client, p) {
        return engine.keys.providersList();
    },
    // Awaited here: these can reject before their first await, and a promise handed back unawaited is
    // only handled a tick later (bun test reports that as an unhandled rejection).
    async "providers.setKey"(engine, client, p) {
        return await engine.keys.addKey(optStr(p.provider), str(p.key, "key"));
    },
    async "providers.connectCli"(engine, client, p) {
        const id = str(p.provider, "provider");
        // Several picked at once (setup) go in turn, whatever becomes of their window: the first with a model is the one new sessions start on.
        const done = engine.connecting.then(() => engine.keys.connectCli(id));
        engine.connecting = done.catch(() => undefined);
        return await done;
    },
    async "providers.signIn"(engine, client, p) {
        const id = str(p.provider, "provider");
        const def = agentCli(id);
        if (!def || def.id !== id) throw new RpcError(`${id} isn't used through a CLI`, "invalid");
        if (!findCli(def.id, def.cli)) throw new RpcError(`${def.name} isn't installed.`, "not_installed");
        if (!engine.cliSignIns.start(id, client)) throw new RpcError(`${def.name} signs in in a terminal.`, "unsupported");
        return null;
    },
    async "providers.signInAct"(engine, client, p) {
        if (!p.action || typeof p.action !== "object") throw new RpcError("Invalid action", "invalid");
        try {
            engine.cliSignIns.act(str(p.provider, "provider"), client, signInAction(p.action));
        } catch (e) {
            throw new RpcError(e instanceof Error ? e.message : String(e), "invalid");
        }
        return null;
    },
    async "providers.install"(engine, client, p) {
        const id = str(p.provider, "provider");
        const def = agentCli(id);
        if (!def || def.id !== id) throw new RpcError(`${id} isn't used through a CLI`, "invalid");
        if (findCli(def.id, def.cli)) return { installed: true };
        if (!def.cli.installCommand) throw new RpcError("That can't be installed from here.", "unsupported");
        // Its end, either way, is read by every window: installed and ready to sign in, or why not.
        const done = () => void engine.refreshListings(true).catch(() => undefined).then(() => engine.broadcast({ type: "models.changed" }));
        // The user asked: one that failed before is tried again.
        if (!startInstall(id, done, true) && !installState(id).installing) throw new RpcError(installState(id).installError ?? `${def.name} couldn't be installed.`, "install_failed");
        engine.broadcast({ type: "models.changed" });
        return { installed: false };
    },
    async "providers.setEnv"(engine, client, p) {
        const id = str(p.provider, "provider");
        if (getProvider(id)?.auth !== "cli") throw new RpcError(`${id} isn't used through a CLI`, "invalid");
        try {
            await saveAgentEnv(id, p.vars);
        } catch (e) {
            throw new RpcError(redact((e as Error).message), "invalid");
        }
        // A running CLI keeps what it started with; its next turn starts a new one (its launch fingerprint changed).
        forgetClient(id);
        void engine.refreshListings(false, [id]);
        return null;
    },
    async "providers.addInstance"(engine, client, p) {
        const base = str(p.base, "base");
        let id: string;
        try {
            id = await addInstance(base, p);
        } catch (e) {
            throw new RpcError(redact((e as Error).message), "invalid");
        }
        // Its models, listed with its setup: only it is asked.
        void engine.refreshListings(false, [id]);
        return { id };
    },
    async "providers.updateInstance"(engine, client, p) {
        const id = str(p.id, "id");
        const had = readAgentConfig(id)?.models ?? [];
        try {
            await updateInstance(id, p);
        } catch (e) {
            throw new RpcError(redact((e as Error).message), "invalid");
        }
        forgetClient(id);
        // A model of its own taken off its list, that its CLI doesn't list either: what was set to it goes back to unset.
        const kept = new Set([...(readAgentConfig(id)?.models ?? []), ...(engine.listings.find((l) => l.provider.id === baseCli(id))?.models.map((m) => m.id) ?? [])]);
        const dropped = new Set(had.filter((m) => !kept.has(m)));
        const reset = dropped.size ? engine.keys.forgetModels((r) => r.provider === id && dropped.has(r.id)) : [];
        void engine.refreshListings(false, [id]);
        if (reset.length) engine.broadcast({ type: "models.changed" });
        return { reset };
    },
    async "providers.removeInstance"(engine, client, p) {
        const id = str(p.id, "id");
        // A turn running on it goes on; its session's next message says to pick another model (cliEnv).
        await removeInstance(id).catch((e) => {
            throw new RpcError(redact((e as Error).message), "invalid");
        });
        forgetClient(id);
        const reset = engine.keys.forgetModels((r) => r.provider === id);
        for (const r of engine.runtimes.values()) r.models.providerGone(id);
        void engine.refreshListings(false, []);
        engine.broadcast({ type: "models.changed" });
        return { reset };
    },
    async "providers.removeKey"(engine, client, p) {
        const id = str(p.provider, "provider");
        if (getProvider(id)?.auth === "cli") {
            // Keep account folders registered and protected until explicitly removed.
            if ((readAgentConfig(id)?.accounts?.length ?? 0) > 0) throw new RpcError("Remove named accounts before turning off this CLI", "invalid");
            // Turns it off here; the CLI stays signed in.
            await turnOffAgent(id);
            engine.plans.stopLimitChecks(id);
            forgetClient(id);
            await engine.keys.afterKeyChange(id);
            return engine.keys.providerRemoved(id);
        }
        const k = await getKey(id);
        if (k?.source === "env") throw new RpcError(`The ${id} key comes from $${k.envVar}; unset it in your shell.`);
        await removeKey(id);
        forgetClient(id);
        await engine.keys.afterKeyChange(id);
        return engine.keys.providerRemoved(id);
    },
} satisfies HandlersFor<keyof AccountsMethods>;
