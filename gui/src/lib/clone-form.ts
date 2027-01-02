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
/** `folder`: with "cloned" (it was there already) and "finished" (before Cancel got there), where it is. */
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
    /** The server's answer, with what it was asked: shown until the next one is in, but acted on only for the same. */
    const [target, setTarget] = createSignal<{ parent: string; path: string; shown?: string; copy?: string; asked: { url: string; parent?: string } }>();
    const [error, setError] = createSignal<CloneError>();
    /** Set while cloning. */
    const [step, setStep] = createSignal<CloneStep>();
    const [cancelling, setCancelling] = createSignal(false);
    /** The name of the other copy being made, when that's what is cloning. */
    const [copying, setCopying] = createSignal<string>();
    /**
     * The repository is in `folder`: to open, or to make another copy of, called `copy` (none once it's this clone that
     * is there). Known as the URL is put in, or only from Clone where the machine doesn't look before.
     */
    const there = (): { folder: string; message: string; copy?: string } | undefined => {
        const e = error(), last = target();
        const t = last?.asked.url === url().trim() && last.asked.parent === parent() ? last : undefined;
        if (step()) return undefined;
        if (e?.folder && (e.code === "cloned" || e.code === "finished")) return { folder: e.folder, message: e.message, copy: e.code === "cloned" ? t?.copy : undefined };
        return t?.copy ? { folder: t.path, message: `Already cloned in ${t.shown ?? t.path}.`, copy: t.copy } : undefined;
    };
    /** Where the clone goes, or is going. */
    const goes = () => {
        const t = target(), name = step() && copying();
        if (!t || !name) return t;
        const as = (p: string) => p.slice(0, p.lastIndexOf("/") + 1) + name;
        return { ...t, path: as(t.path), shown: t.shown && as(t.shown) };
    };
    /** What went wrong, besides that it's there already. */
    const failed = () => (there()?.message === error()?.message ? undefined : error());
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
        const mine = ++asks, asked = { url: url().trim(), parent: parent() };
        try {
            const at = await link.call("projects.cloneTarget", asked);
            if (mine === asks) setTarget({ ...at, asked });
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
    /** `name`: as another copy, by that name. */
    async function clone(name?: string) {
        if (step() || !url().trim()) return;
        if (timer) void ask();
        const mine = (id = crypto.randomUUID());
        setError(undefined);
        setCancelling(false);
        setCopying(name);
        setStep({});
        const sent = link.state === "open";
        const off = link.onEvent((e) => {
            if (e.type === "projects.cloning" && e.id === mine) setStep({ step: e.step, percent: e.percent });
        });
        let project: ProjectInfo | undefined;
        let why: CloneError | undefined;
        try {
            project = await link.call("projects.clone", { id: mine, url: url().trim(), parent: parent(), name });
        } catch (e) {
            why = said(e);
            if (why.code === "disconnected") why.message = sent ? "Disconnected. It may still be cloning, and will be in the project menu when it's done." : "Not connected. Try again in a moment.";
        }
        off();
        const stopped = cancelling();
        setStep(undefined);
        setCancelling(false);
        if (!project) {
            setError(stopped && why?.code === "cancelled" ? undefined : why);
            // It has been looked at now: what another copy would be called.
            if (why?.code === "cloned") void ask();
            return;
        }
        // It was done before Cancel got there: the user stays in the form, and is told.
        if (stopped) return void setError({ code: "finished", message: "It finished before it could be cancelled.", folder: project.path });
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
    return { url, setUrl, target, goes, there, setFolder, error, failed, step, cancelling, clone, cancel };
}
