// Cloning a repository for a new session, on the machine it's on: the window's form (gui/src/lib/clone-form.ts), with the
// page over New session that shows it. Put away while it clones, the clone goes on, and a toast says how it ended.

import { createRoot, createSignal } from "solid-js";
import type { ProjectInfo } from "@shared/protocol";
import { createCloneForm, type CloneForm } from "../../../gui/src/lib/clone-form";
import type { Rpc } from "../../../gui/src/lib/rpc";
import { changeFolder } from "../../../gui/src/state/clone";
import { app, homeOn, machineProjectsAgain, rpcFor, toast } from "../../../gui/src/state/app";
import { folderPickerOpen } from "../../../gui/src/state/ui";
import { openFolder } from "./actions";
import { forgets, machineOfKey } from "./hub";
import { nameOn } from "./views/sessions";

export interface Clone {
    on: string;
    form: CloneForm;
    change: () => Promise<void>;
    /** `name`: as another copy, by that name. */
    start: (name?: string) => Promise<void>;
    open: (path: string) => Promise<void>;
}

const [clone, setClone] = createSignal<Clone & { end: () => void }>();
export const cloning = clone;
/** Its page is up, and which showing of it that is. */
const [up, setUp] = createSignal<number>();
export const cloneUp = up;
let shows = 0;

function drop() {
    clone()?.end();
    setUp(undefined);
    setClone(undefined);
}
forgets.add((key) => void (clone()?.on === key && drop()));

/** The page: on the clone that's running, or that failed while it was away; else a new one. */
export function askClone() {
    const on = homeOn(), had = clone();
    if (on === undefined) return;
    if (!had || (had.on !== on && !had.form.step())) {
        drop();
        setClone(createRoot((end) => make(on, rpcFor(undefined), end)));
    }
    setUp(++shows);
}
/** Closed by the user. One that's running goes on. */
export const putCloneAway = () => (clone()?.form.step() ? void setUp(undefined) : drop());

function make(on: string, link: Rpc, end: () => void) {
    const form = createCloneForm(link, { machine: nameOn(on) ?? on, done: cloned });
    const open = (path: string) => (drop(), openFolder(on, path));
    /** The clone's own page is what's on screen. */
    const watched = () => clone() === c && up() !== undefined && homeOn() === on && app.activeId === undefined && !folderPickerOpen();
    function cloned(project: ProjectInfo) {
        if (watched()) return void open(project.path).catch((e: Error) => toast(e.message, "error"));
        if (clone() === c) drop();
        say(project);
    }
    function say(project: ProjectInfo) {
        toast(`Cloned ${project.name}`, "success", { label: "Open", run: () => openFolder(on, project.path) });
        void machineProjectsAgain(on, link);
    }
    async function start(name?: string) {
        const url = form.url().trim(), sent = link.state === "open";
        await form.clone(name);
        const e = form.error(), to = form.target()?.path;
        if (!e || clone() !== c) return;
        if (up() === undefined) toast(e.message, "error");
        if (e.code === "disconnected" && sent) void look(url, name ? to?.replace(/[^/]*$/, name) : to);
    }
    /**
     * The connection went while it cloned (iOS suspends the app). The machine goes on with it, and has it among its
     * projects once it's done: looked for there, less often as time goes, for half an hour.
     */
    async function look(url: string, path: string | undefined) {
        const until = Date.now() + 30 * 60_000;
        for (let wait = 1000; path && Date.now() < until; wait = Math.min(30_000, wait * 1.5)) {
            await opened(link, wait);
            if (!machineOfKey(on)) return;
            const project = (await link.call("projects.recent", {}).catch(() => [])).find((p) => p.path === path && p.exists);
            if (!project) continue;
            // Still waited for here: as if it had been heard. Else the user has gone on to something else.
            return watched() && !form.step() && form.url().trim() === url ? cloned(project) : say(project);
        }
    }
    const c = { on, form, end, start, open, change: () => changeFolder(link, form) };
    return c;
}

/** `ms` from now; sooner as the connection is back. */
function opened(link: Rpc, ms: number) {
    return new Promise<void>((resolve) => {
        const off = link.onState((s) => s === "open" && done());
        const timer = setTimeout(done, ms);
        function done() {
            off();
            clearTimeout(timer);
            resolve();
        }
    });
}
