// The listing and any changes to it belong to the same machine and project,
// even if another session takes the foreground while Settings is open.
import { batch, createSignal } from "solid-js";
import type { PluginActionParams, PluginsInfo } from "@shared/protocol";
import { app, handleFor, homeOn, isNoProject, linkFor, machineOf, reportError, rowOf, rpc, toast } from "./app";
import { machine } from "../lib/platform";
import { canInstallHere } from "../lib/plugins";

export function pluginFolder(on: string): string | undefined {
    const id = app.activeId;
    const target = on || machine || "";
    if (id === undefined) return (homeOn() ?? machine ?? "") === target && !isNoProject() ? app.homeCwd : undefined;
    // A managed worktree has its own project settings. Home can still
    // point to the checkout it came from, or to a previous session.
    return (machineOf(id) ?? "") === target ? rowOf(id)?.cwd ?? handleFor(id)?.view.state.cwd : undefined;
}

export function pluginCatalog() {
    const [info, setInfo] = createSignal<PluginsInfo>();
    const [loading, setLoading] = createSignal(true);
    const [error, setError] = createSignal<string>();
    const [busy, setBusy] = createSignal<string>();
    let origin: { link: typeof rpc; cwd?: string } | undefined;
    let request = 0;

    function close() {
        request++;
        origin = undefined;
    }

    async function load(on: string, cwd: string | undefined) {
        if (busy()) return;
        close();
        const mine = request;
        batch(() => {
            setLoading(true);
            setInfo(undefined);
            setError(undefined);
        });
        try {
            const link = on ? await linkFor(on) : rpc;
            if (mine !== request) return;
            const listing = await link.call("plugins.list", { cwd });
            if (mine !== request) return;
            origin = { link, cwd: listing.cwd ?? cwd };
            setInfo(listing);
            return listing;
        } catch (e) {
            if (mine !== request) return;
            setError((e as Error)?.message ?? String(e));
            throw e;
        } finally {
            if (mine === request) setLoading(false);
        }
    }

    async function change(key: string, params: PluginActionParams): Promise<boolean> {
        const from = origin;
        if (busy() || !from) return false;
        if ("scope" in params && params.scope && params.scope !== "user" && !canInstallHere(info())) return false;
        setBusy(key);
        try {
            const r = await from.link.call("plugins.action", { ...params, cwd: from.cwd } as PluginActionParams);
            toast(r.message.split("\n")[0]!.replace(/^✔\s*/, ""), "success");
            if (origin !== from) return false;
            setInfo(r);
            return true;
        } catch (e) {
            reportError(e);
            return false;
        } finally {
            setBusy(undefined);
        }
    }

    return { info, loading, error, busy, load, change, close };
}
