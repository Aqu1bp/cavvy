// Cloning a repository from a Git URL (docs/starting-sessions.md, "From a Git URL"): the URL, where it goes, how far the
// clone is and what went wrong. A URL can hold a password: it's only ever sent to the server, and the server's words
// never have it.
import { createSignal, onCleanup } from "solid-js";
import type { ProjectInfo } from "@shared/protocol";
import { RpcError, type Rpc } from "./rpc";

/** How long typing has to stop before the server is asked where it would go. */
const ASK_MS = 250;

export interface CloneStep {
    /** In plain words; undefined until the server sends the first. */
    step?: string;
    percent?: number;
}
/** `folder`: with "cloned", where it is. */
export interface CloneError {
    message: string;
    code?: string;
    folder?: string;
}

export type CloneForm = ReturnType<typeof createCloneForm>;
export function createCloneForm(link: Pick<Rpc, "state" | "call" | "onEvent">, o: { /** The server's, as the user knows it. */ machine: string; /** Cloned. */ done: (project: ProjectInfo) => void }) {
    const [url, write] = createSignal("");
    /** The folder the user picked for it to go in. */
    const [parent, setParent] = createSignal<string>();
    const [target, setTarget] = createSignal<{ parent: string; path: string; shown?: string }>();
    const [error, setError] = createSignal<CloneError>();
    /** Set while cloning. */
    const [step, setStep] = createSignal<CloneStep>();
    const [cancelling, setCancelling] = createSignal(false);
    let id = "";
    let asks = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => {
        asks++;
        clearTimeout(timer);
    });

    const said = (e: unknown): CloneError => {
        const code = e instanceof RpcError ? e.code : undefined;
        if (code === "unknown_method") return { code, message: `Update Cavvy on ${o.machine} to clone there.` };
        return { code, message: e instanceof Error ? e.message : String(e), folder: e instanceof RpcError ? e.folder : undefined };
    };
    /** Where it would go; an answer for a URL or a folder that has changed since says nothing. */
    async function ask() {
        clearTimeout(timer);
        timer = undefined;
        const mine = ++asks;
        try {
            const at = await link.call("projects.cloneTarget", { url: url().trim(), parent: parent() });
            if (mine === asks) setTarget(at);
        } catch (e) {
            if (mine !== asks) return;
            // Half-typed, it isn't a URL yet: that's said when Clone is pressed.
            setTarget(undefined);
            const why = said(e);
            if (why.code === "unknown_method") setError(why);
        }
    }
    function setUrl(text: string) {
        write(text);
        if (error()?.code !== "unknown_method") setError(undefined);
        clearTimeout(timer);
        timer = undefined;
        asks++;
        if (text.trim()) timer = setTimeout(() => void ask(), ASK_MS);
        else setTarget(undefined);
    }
    function setFolder(path: string) {
        setParent(path);
        setError(undefined);
        return ask();
    }
    async function clone() {
        if (step() || !url().trim()) return;
        if (timer) void ask();
        const mine = (id = crypto.randomUUID());
        setError(undefined);
        setCancelling(false);
        setStep({});
        const sent = link.state === "open";
        const off = link.onEvent((e) => {
            if (e.type === "projects.cloning" && e.id === mine) setStep({ step: e.step, percent: e.percent });
        });
        let project: ProjectInfo | undefined;
        let why: CloneError | undefined;
        try {
            project = await link.call("projects.clone", { id: mine, url: url().trim(), parent: parent() });
        } catch (e) {
            why = said(e);
            if (why.code === "disconnected") why.message = sent ? "Disconnected. It may still be cloning, and will be in the project menu when it's done." : "Not connected. Try again in a moment.";
        }
        off();
        const stopped = cancelling();
        setStep(undefined);
        setCancelling(false);
        if (!project) return void setError(stopped && why?.code === "cancelled" ? undefined : why);
        // It was done before Cancel got there: the user stays in the form, and is told.
        if (stopped) return void setError({ code: "cloned", message: "It finished before it could be cancelled.", folder: project.path });
        o.done(project);
    }
    /** Stops the clone: the form is back once nothing of it is left. */
    async function cancel() {
        if (!step() || cancelling()) return;
        const mine = id;
        setCancelling(true);
        try {
            await link.call("projects.cloneCancel", { id: mine });
        } catch {
            // It goes on, and can be cancelled again. (Disconnected, clone() says so.)
            if (id === mine) setCancelling(false);
        }
    }
    return { url, setUrl, target, setFolder, error, step, cancelling, clone, cancel };
}
