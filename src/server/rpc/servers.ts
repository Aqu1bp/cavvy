import type { ServersMethods } from "../protocol";
import { str, fingerprints, optId, fields, port } from "./args";
import { applySync, syncedAnswer } from "../../servers/sync";
import { applyStateFrom, syncedStateFor } from "../../servers/sync-merge";
import { findRecipe, signInRecipes } from "../../agent/sign-in-recipes";
import { RpcError } from "../../util/rpc-error";
import { homedir } from "os";
import { loadSettings } from "../../config/settings";
import { loadCustomCommands } from "../../agent/custom-commands";
import { keybindingsPath, readKeybindings } from "../../keybindings/file";
import { listThemes } from "../../themes/store";
import type { HandlersFor } from "./handler";

export const servers = {
    async "sync.files"(engine, client, p) {
        if (!engine.o.away) throw new RpcError("Only a server takes another machine's skills.", "unsupported");
        return syncedAnswer(client.signedInAs, p.digest);
    },
    async "sync.apply"(engine, client, p) {
        if (!engine.o.away) throw new RpcError("Only a server takes another machine's skills.", "unsupported");
        return await engine.sync.enqueueSync(async () => {
            let changed: string[] = [];
            try {
                const r = applySync(p.files, p.remove, undefined, client.signedInAs);
                changed = r.changed;
                return { written: r.written, removed: r.removed };
            } finally {
                // A command added or changed (some, before a failure) is one the / menu and a sent /name know at once.
                // Skills, agents and memory are read again by themselves.
                for (const ws of engine.workspaces.values()) ws.commands = loadCustomCommands(ws.cwd, ws.trusted);
                if (changed.some((f) => f.startsWith(".cavvy/themes/"))) engine.broadcast({ type: "themes.changed", themes: listThemes() });
                if (changed.includes(".cavvy/keybindings.json")) engine.broadcast({ type: "keybindings.changed", keybindings: { path: keybindingsPath(), ...readKeybindings() } });
            }
        });
    },
    async "sync.state"(engine, client, p) {
        if (!engine.o.away) throw new RpcError("Only a server takes another machine's state.", "unsupported");
        return await syncedStateFor(client.signedInAs, p.signIns === true);
    },
    async "sync.applyState"(engine, client, p) {
        if (!engine.o.away) throw new RpcError("Only a server takes another machine's state.", "unsupported");
        return await engine.sync.takeState(() => applyStateFrom(client.signedInAs ?? "", p.digest, p.payload, p.signIns === true));
    },
    async "servers.list"(engine, client, p) {
        return { servers: (await engine.machines.servers(client)).list() };
    },
    async "servers.relay"(engine, client, p) {
        const servers = await engine.machines.servers(client);
        const params = Array.isArray(p.params) ? {} : (fields(p.params) ?? {});
        const name = str(p.name, "name");
        try {
            return await servers.relay(name, str(p.method, "method"), params);
        } catch (e) {
            // Whose words they are: the server's own are always said to be its, whatever they say.
            const said = (e as Error).message;
            throw new RpcError((e as { theirs?: boolean }).theirs ? `${name}: ${said}` : said, (e as { code?: string }).code ?? "failed");
        }
    },
    async "servers.overview"(engine, client, p) {
        const servers = await engine.machines.servers(client);
        client.watching = true;
        // Taken first: a change sent while the list is made is put back on top of it.
        const seq = engine.listSeq;
        return { machines: servers.watchAll(), seq };
    },
    async "servers.add"(engine, client, p) {
        const servers = await engine.machines.servers(client, str(p.name, "name"));
        const name = str(p.name, "name");
        const draft = { name, destination: str(p.destination, "destination"), ...(typeof p.port === "number" ? { port: p.port } : {}), ...(typeof p.identityFile === "string" && p.identityFile ? { identityFile: p.identityFile } : {}), ...(typeof p.sync === "boolean" ? { sync: p.sync } : {}) };
        const trust = fingerprints(p.trust);
        return await servers.add(draft, trust ? servers.trust(name, trust) : undefined).finally(() => void engine.machines.serversChanged(true));
    },
    async "servers.copy"(engine, client, p) {
        return await (await engine.machines.servers(client, str(p.name, "name"))).copy(str(p.name, "name"));
    },
    async "servers.sync"(engine, client, p) {
        return { results: await (await engine.machines.servers(client)).syncNow(optId(p.name, "name")) };
    },
    async "servers.setSync"(engine, client, p) {
        if (typeof p.on !== "boolean") throw new RpcError("Say on or off", "invalid");
        (await engine.machines.servers(client)).setSync(str(p.name, "name"), p.on);
        return null;
    },
    async "servers.check"(engine, client, p) {
        return await (await engine.machines.servers(client, str(p.name, "name"))).check(str(p.name, "name"));
    },
    async "servers.connect"(engine, client, p) {
        const name = str(p.name, "name");
        const servers = await engine.machines.servers(client, name);
        const trust = fingerprints(p.trust);
        if (trust) servers.trust(name, trust);
        // The window is on that server now: what that server says, it hears from there. Not for a connection of
        // its own to it (`link`): the window stays here, and what it isn't told from there it's told from here.
        if (p.link !== true) client.machine = name;
        return await servers.connect(name, { retry: p.retry === true, renew: p.renew === true });
    },
    async "servers.update"(engine, client, p) {
        const name = str(p.name, "name");
        const servers = await engine.machines.servers(client, name);
        const trust = fingerprints(p.trust);
        if (trust) servers.trust(name, trust);
        return await servers.update(name, p.force === true, p.stop === true);
    },
    async "servers.disconnect"(engine, client, p) {
        await (await engine.machines.servers(client)).disconnect(str(p.name, "name"));
        return null;
    },
    async "servers.stop"(engine, client, p) {
        await (await engine.machines.servers(client)).stop(str(p.name, "name"));
        return null;
    },
    async "servers.remove"(engine, client, p) {
        const name = str(p.name, "name");
        const links = await engine.machines.servers(client);
        const out = await links.remove(name);
        engine.lending.dropGuests(name);
        void engine.machines.serversChanged(true);
        return out;
    },
    async "servers.restore"(engine, client, p) {
        (await engine.machines.servers(client)).restore(str(p.name, "name"));
        void engine.machines.serversChanged(true);
        return null;
    },
    async "servers.mcpCallback"(engine, client, p) {
        return engine.mcpSignIns.mcpCallback(client, str(p.name, "name"), str(p.url, "url"));
    },
    async "servers.forward"(engine, client, p) {
        if (engine.o.away) throw new RpcError("Servers are managed from your own machine.", "unsupported");
        const at = port(p.port);
        const entry = (await import("../../servers/store")).getServer(str(p.name, "name"));
        if (!entry) throw new RpcError(`No server is called ${p.name}.`, "invalid");
        // The card is the server's word. Which port this machine listens on is this machine's: only the one a sign-in of the user's own here says its page calls.
        const known = findRecipe(str(p.target, "target"), signInRecipes(loadSettings(homedir(), { trusted: false }).signIns));
        if (![known?.here, known?.away].some((w) => w?.flow === "callback" && w.port === at)) throw new RpcError("This machine has no sign-in that uses that port. Add the sign-in to Cavvy's settings here too.", "invalid");
        await engine.mcpSignIns.forward(client, entry, at);
        return null;
    },
    async "servers.unforward"(engine, client, p) {
        engine.mcpSignIns.unforward(client, str(p.name, "name"), port(p.port));
        return null;
    },
} satisfies HandlersFor<keyof ServersMethods>;
