// A project's scripts, as the desktop keeps them (gui/src/components/ProjectScripts.tsx): named one-line commands,
// kept by the machine per project and run only from here, in a terminal of their own, the script's command typed into
// it once the terminal is ready (scripts.run, then terminal.arm: panes/term/connection.ts does both).

import { router } from "expo-router";
import type { ProjectScript, ProjectScripts, ScriptIcon } from "@shared/protocol";
import { say } from "../state/app";
import type { Machine } from "../state/machine";
import { Store } from "../state/store";
import { newTermId, termConn } from "../panes/term/connection";
import { Bug, FlaskConical, Hammer, ListChecks, Play, Wrench } from "../ui/icons";

export const GLYPHS: Record<ScriptIcon, { icon: typeof Play; label: string }> = {
    play: { icon: Play, label: "Run" },
    test: { icon: FlaskConical, label: "Test" },
    lint: { icon: ListChecks, label: "Lint" },
    build: { icon: Hammer, label: "Build" },
    setup: { icon: Wrench, label: "Setup" },
    debug: { icon: Bug, label: "Debug" },
};

/** Each project's scripts as last heard, by machine and folder: the editor reads the one it edits from here. */
export const scriptLists = new Store<Record<string, ProjectScripts>>({});
export const listKey = (machine: Machine, cwd: string) => `${machine.id}|${cwd}`;

export async function loadScripts(machine: Machine, cwd: string): Promise<ProjectScripts> {
    const list = await machine.call("scripts.list", { cwd });
    scriptLists.set((all) => ({ ...all, [listKey(machine, cwd)]: list }));
    return list;
}

const put = (machine: Machine, cwd: string, list: ProjectScripts) => scriptLists.set((all) => ({ ...all, [listKey(machine, cwd)]: list }));

/**
 * Runs a script in a new terminal of the session's folder, and shows it. The terminal starts it as the desktop's does:
 * its shell opened with the script (scripts.run), then armed once what was typed meanwhile has gone.
 */
export function runScript(machine: Machine, cwd: string, script: ProjectScript) {
    const id = newTermId();
    // How it starts is the terminal's to keep (the first start it's told wins): the screen only shows it.
    termConn(machine, id).show({ kind: "new", cwd, script: script.id })();
    router.back();
    router.push({ pathname: "/terminal" as never, params: { machine: machine.id, id, cwd, script: script.id } });
}

/** Moves the script at `index` one up. */
export async function moveUp(machine: Machine, cwd: string, list: ProjectScripts, index: number) {
    if (index < 1) return;
    const ids = list.scripts.map((s) => s.id);
    [ids[index - 1], ids[index]] = [ids[index]!, ids[index - 1]!];
    // Shown moved at once; the machine's answer is the order it keeps.
    put(machine, cwd, { ...list, scripts: ids.map((id) => list.scripts.find((s) => s.id === id)!) });
    try {
        put(machine, cwd, await machine.call("scripts.reorder", { cwd, ids }));
    } catch (e) {
        say((e as Error).message || "Couldn't move it", "error");
        await loadScripts(machine, cwd).catch(() => undefined);
    }
}

/** Deletes a script, with Undo: it's added again where it was. */
export async function deleteScript(machine: Machine, cwd: string, list: ProjectScripts, script: ProjectScript) {
    const index = list.scripts.findIndex((s) => s.id === script.id);
    put(machine, cwd, { ...list, scripts: list.scripts.filter((s) => s.id !== script.id) });
    try {
        await machine.call("scripts.delete", { cwd, id: script.id });
    } catch (e) {
        say((e as Error).message || "Couldn't delete it", "error");
        await loadScripts(machine, cwd).catch(() => undefined);
        return;
    }
    say("Script deleted", "info", {
        label: "Undo",
        run: async () => {
            const back = await machine.call("scripts.save", { cwd, name: script.name, command: script.command, icon: script.icon ?? null, runOnWorktreeCreate: script.runOnWorktreeCreate === true });
            const now = await machine.call("scripts.list", { cwd });
            const ids = now.scripts.map((s) => s.id).filter((id) => id !== back.id);
            ids.splice(Math.max(0, Math.min(index, ids.length)), 0, back.id);
            put(machine, cwd, await machine.call("scripts.reorder", { cwd, ids }));
        },
    });
}
