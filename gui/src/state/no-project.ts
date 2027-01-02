// Home with no project: each session sent from there gets a new folder of its own (docs/starting-sessions.md). Loaded
// by what offers it (Home's project menu, setting up, the command palette).

import { batch } from "solid-js";
import { RpcError } from "../lib/rpc";
import { machine } from "../lib/platform";
import { app, homeKey, homeOn, refreshProjects, rememberHomeInspection, reportError, rpcFor, toast } from "./app";
import { newSession } from "./actions";
import { inspect } from "./home-ahead";

let asked = 0;

/** Home with no project, on the machine it's on, unless the user has gone elsewhere by the time it's ready. `name`: that machine's, where the user gave it another (the phone). */
export async function openNoProject(name?: string): Promise<void> {
    const mine = ++asked;
    const on = homeOn();
    const { activeId, homeCwd } = app;
    const here = () => mine === asked && app.activeId === activeId && app.homeCwd === homeCwd && homeOn() === on;
    try {
        const link = rpcFor(undefined);
        const info = await link.call("projects.none", {});
        // Shown with it, rather than the last folder's answers until this one's are in.
        await inspect(link, on, info.path, Promise.resolve(info));
        if (!here()) return;
        batch(() => {
            rememberHomeInspection(homeKey(info.path, on), info);
            newSession(info.path, { machine: on === undefined ? machine : on || undefined });
        });
        if (on === undefined) void refreshProjects();
    } catch (e) {
        if (e instanceof RpcError && e.code === "unknown_method") toast(`Update Cavvy on ${(name ?? on ?? machine) || "this computer"} to start without a project.`, "warn");
        else reportError(e);
    }
}
