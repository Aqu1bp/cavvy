// Scripts are shared by all checkouts, but commands run in the folder the user chose.
// Keep one list and its listeners for the lifetime of that folder on screen.
import { createEffect, createSignal, on, onCleanup } from "solid-js";
import { SCRIPT_LIMITS, type ProjectScripts } from "@shared/protocol";
import { connFor, reportError, rpcFor } from "./app";

export function projectScripts(id: string | undefined, cwd: string) {
    const link = rpcFor(id);
    const [list, setList] = createSignal<ProjectScripts>();
    const [error, setError] = createSignal<string>();
    const [writing, setWriting] = createSignal(false);
    const [closed, setClosed] = createSignal(false);
    let load = 0;
    const online = () => !closed() && connFor(id) === "open" && rpcFor(id) === link;
    const refresh = async () => {
        if (!online()) return;
        const n = ++load;
        try {
            const result = await link.call("scripts.list", { cwd });
            if (load === n) (setList(result), setError(undefined));
        } catch (e) {
            if (load === n) (setList(undefined), setError(e instanceof Error ? e.message : String(e)));
        }
    };
    const off = link.onEvent((e) => {
        if (e.type === "scripts.changed" && (!list() || list()!.project === e.project)) void refresh();
    });
    createEffect(on(online, (ready) => {
        if (ready) void refresh();
        else load++;
    }));
    onCleanup(() => { load++; off(); setClosed(true); });

    const scripts = () => list()?.scripts ?? [];
    const main = () => scripts().find((s) => s.id === list()?.lastUsed) ?? scripts()[0];
    const full = () => scripts().length >= SCRIPT_LIMITS.perProject;
    const change = async (action: "up" | "delete", script: string) => {
        if (writing() || !online()) return;
        const ids = scripts().map((s) => s.id);
        const i = ids.indexOf(script);
        if (i < 0 || (action === "up" && !i)) return;
        const n = load;
        setWriting(true);
        try {
            // The server broadcasts before replying. Never put a late reply
            // over a newer list (including another window's edits).
            if (action === "up") {
                [ids[i - 1], ids[i]] = [ids[i]!, ids[i - 1]!];
                const result = await link.call("scripts.reorder", { cwd, ids });
                if (load === n) setList(result);
            } else {
                await link.call("scripts.delete", { cwd, id: script });
                if (load === n) await refresh();
            }
        } catch (e) {
            reportError(e);
            await refresh();
        } finally {
            setWriting(false);
        }
    };
    return { link, cwd, online, closed, list, error, writing, scripts, main, full, change, refresh };
}
