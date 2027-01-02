// Cloning a repository for Home (lib/clone-form.ts has the form), on the machine Home is on as it's asked for. The
// window's dialog (components/CloneDialog.tsx) draws it.

import { createSignal } from "solid-js";
import type { ProjectInfo } from "@shared/protocol";
import { createCloneForm, type CloneForm } from "../lib/clone-form";
import { machine } from "../lib/platform";
import type { Rpc } from "../lib/rpc";
import { app, homeOn, machineProjectsAgain, refreshProjects, rpcFor, toast } from "./app";
import { newSession, openProject } from "./actions";
import { setFolderPickerOpen } from "./ui";

export interface CloneRequest {
    link: Rpc;
    /** The machine, as homeOn() names it. */
    on: string | undefined;
    /** The session on screen as it was asked for, if one was. */
    from: string | undefined;
    /** Opens the new folder, instead of Home as it is (setting up). */
    open?: (path: string) => unknown;
}

export const [cloneRequest, setCloneRequest] = createSignal<CloneRequest>();

/** Asks for a URL to clone. One already asked for stays: it may be cloning. */
export function askClone(open?: (path: string) => unknown) {
    if (!cloneRequest()) setCloneRequest({ link: rpcFor(undefined), on: homeOn(), from: app.activeId, open });
}

/** Another folder for it to go in, picked on the machine it's cloned on (`link`). */
export async function changeFolder(link: Rpc, form: Pick<CloneForm, "target" | "setFolder">) {
    const at = form.target()?.parent;
    // ~/Projects may not be there yet.
    const start = at && (await link.call("fs.dirs", { path: at }).then((l) => l.path, () => "~"));
    const chosen = await new Promise<string | undefined>((then) => setFolderPickerOpen({ then, link, title: "Clone into", action: "Choose this folder", start }));
    if (chosen) await form.setFolder(chosen);
}

export function createClone(r: CloneRequest) {
    const here = () => homeOn() === r.on;
    const go = (path: string) => {
        if (!here()) return newSession(path, { machine: r.on === undefined ? machine : r.on || undefined });
        return app.activeId === r.from && r.open ? r.open(path) : openProject(path, true);
    };
    const open = (path: string) => {
        // The dialog first: it gives the keyboard back to what had it, and the message box takes it after.
        setCloneRequest(undefined);
        void go(path);
    };
    const form = createCloneForm(r.link, {
        machine: (r.on ?? machine) || "this computer",
        done(project: ProjectInfo) {
            if (app.activeId === r.from && here()) return open(project.path);
            // The user is somewhere else by now, and stays there.
            setCloneRequest(undefined);
            toast(`Cloned ${project.name}`, "success", { label: "Open", run: () => void go(project.path) });
            void (r.on === undefined ? refreshProjects().catch(() => undefined) : machineProjectsAgain(r.on, r.link));
        },
    });
    const change = () => changeFolder(r.link, form);
    /** Escape, a click outside and Cancel: a clone under way is stopped, and the form is back. */
    const leave = () => (form.step() ? void form.cancel() : setCloneRequest(undefined));
    return { ...form, open, change, leave };
}
