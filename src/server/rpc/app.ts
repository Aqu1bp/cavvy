import type { AppMethods } from "../protocol";
import { str, optStr, optNum, num, fields } from "./args";
import { homedir, hostname, userInfo } from "os";
import { APP_VERSION, cavvyHome } from "../../config/paths";
import { redact } from "../../util/redact";
import { whole } from "../../util/scrub";
import { PROTOCOL_VERSION, type HelloResult, type KeybindingsFile } from "../protocol";
import { ensureKeybindingsFile, keybindingsPath, readKeybindings } from "../../keybindings/file";
import { listThemes, removeTheme, restoreTheme } from "../../themes/store";
import { ID as THEME_ID } from "../../themes/format";
import { pluginLogo } from "../../plugins/logos";
import type { HandlersFor } from "./handler";

export const app = {
    async "server.lag"(engine, client, p) {
        return (await import("../loop-lag")).loopLag({ reset: p.reset === true });
    },
    async "server.unsaved"(engine, client, p) {
        return {
            sessions: [...engine.runtimes.values()].filter((rt) => rt.session.unsaved).map((rt) => ({ id: rt.id, title: rt.title ?? rt.firstPrompt() ?? "" })),
            // What quitting the desktop app would stop: this computer's sessions that are working (a response, a
            // question, queued messages, shells or tasks running). None once an update restarts the app: Update asked first.
            working: engine.updates.get().updating?.restarting ? 0 : [...engine.runtimes.values()].filter((rt) => !rt.guest && !rt.idle).length,
        };
    },
    async "server.memory"(engine, client, p) {
        return (await import("../memory-probe")).serverMemory({ types: p.types === true });
    },
    async "hello"(engine, client, p) {
        for (const message of engine.unshown.splice(0)) client.send({ type: "toast", level: "error", message });
        const startCwd = engine.o.startCwd && engine.o.startCwd !== homedir() ? engine.o.startCwd : undefined;
        let user = "";
        try {
            user = userInfo().username;
        } catch {
            user = process.env.USER ?? "";
        }
        // What a window needs to know to show other machines at all: none of that is loaded otherwise.
        // A servers file that can't be read says so where servers are managed, not here: this is every window's first call.
        const servers = engine.o.away
            ? 0
            : await import("../../servers/store")
                  .then((m) => m.listServers().length)
                  .catch(() => 0);
        return { version: APP_VERSION, protocol: PROTOCOL_VERSION, home: cavvyHome(), platform: process.platform, homeDir: homedir(), user, host: hostname().replace(/\.local$/, ""), startCwd, ...(servers ? { servers } : {}), ...(client.far ? { far: true } : {}) } satisfies HelloResult;
    },
    async "keybindings.get"(engine, client, p) {
        return { path: keybindingsPath(), ...readKeybindings() } satisfies KeybindingsFile;
    },
    async "themes.list"(engine, client, p) {
        return listThemes();
    },
    async "themes.remove"(engine, client, p) {
        const r = { text: removeTheme(str(p.id, "id")) };
        engine.machines.serverLinks?.resyncAll();
        return r;
    },
    async "themes.restore"(engine, client, p) {
        restoreTheme(str(p.id, "id"), str(p.text, "text"), undefined, p.replace === true);
        engine.machines.serverLinks?.resyncAll();
        return null;
    },
    async "themes.report"(engine, client, p) {
        const r = p;
        const [veil, veilMost] = [optNum(r.veil), optNum(r.veilMost)];
        if (typeof r.request === "string") engine.themeReports.get(r.request)?.({ request: r.request, shown: r.shown === true, ...(r.scheme === "light" || r.scheme === "dark" ? { scheme: r.scheme } : {}), ...(veil !== undefined ? { veil } : {}), ...(veilMost !== undefined ? { veilMost } : {}), ...(Array.isArray(r.failed) ? { failed: r.failed.filter((n): n is number => optNum(n) !== undefined).slice(0, 60) } : {}), ...(r.still === true ? { still: true } : {}), ...(typeof r.picture === "string" && r.picture.length < 2_000_000 && /^[A-Za-z0-9+/]+=*$/.test(r.picture) ? { picture: r.picture } : {}) });
        return null;
    },
    async "themes.showing"(engine, client, p) {
        const id = typeof p.id === "string" && THEME_ID.test(p.id) ? p.id : null;
        client.theme = { id, scheme: p.scheme === "light" ? "light" : "dark", at: Date.now() };
        return null;
    },
    async "keybindings.create"(engine, client, p) {
        const path = keybindingsPath();
        return { created: ensureKeybindingsFile(path), path };
    },
    async "plugins.list"(engine, client, p) {
        return engine.sync.pluginsInfo(optStr(p.cwd));
    },
    async "plugins.action"(engine, client, p) {
        const r = await engine.sync.pluginAction(p);
        engine.machines.serverLinks?.resyncAll();
        return r;
    },
    async "plugins.logo"(engine, client, p) {
        return pluginLogo(str(p.owner, "owner"));
    },
    async "settings.get"(engine, client, p) {
        return engine.guiSettings(optStr(p.cwd));
    },
    async "settings.update"(engine, client, p) {
        const r = engine.updateGuiSettings(fields(p.patch) ?? {});
        engine.machines.serverLinks?.resyncAll();
        return r;
    },
    async "app.update.get"(engine, client, p) {
        return engine.updates.get();
    },
    async "app.update.check"(engine, client, p) {
        return await engine.updates.check({ maxAgeMs: num(p.maxAgeMs, 0) });
    },
    async "app.update.start"(engine, client, p) {
        return await engine.updates.update();
    },
    async "problem.report"(engine, client, p) {
        engine.o.problem?.({ source: "window", message: whole(redact(str(p.message, "message")), 16_000), stack: typeof p.stack === "string" ? whole(redact(p.stack), 16_000) : undefined, session: typeof p.session === "string" ? p.session.slice(0, 200) : undefined });
        return null;
    },
} satisfies HandlersFor<keyof AppMethods>;
