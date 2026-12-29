// Branch, destination and the setup script the user previewed. The caller
// supplies Home's connection and opens the new folder on success.
import { createSignal, onCleanup } from "solid-js";
import { defaultFolder } from "../../../src/util/worktree-path";
import { RpcError, type Rpc } from "./rpc";
import { asksForSetup, setupNote, type SetupNote } from "./setup";

export type Field = "branch" | "base" | "location" | "general";

const FIELD_OF: Record<string, Field> = {
    invalid_branch: "branch",
    branch_exists: "branch",
    branch_in_use: "branch",
    bad_base: "base",
    bad_folder: "location",
    bad_location: "location",
    path_exists: "location",
    path_outside: "location",
};

/** `folder`: with needs_trust, the folder the server says to trust. */
export type FormError = { field: Field; message: string; code?: string; folder?: string };

export const errorOf = (e: unknown): FormError => {
    const code = e instanceof RpcError ? e.code : undefined;
    return { field: (code && FIELD_OF[code]) || "general", message: e instanceof Error ? e.message : String(e), code, folder: e instanceof RpcError ? e.folder : undefined };
};

export function createWorktreeForm(rpc: Pick<Rpc, "call" | "onEvent">, r: { cwd: string; main: string; base: string }, draft: () => string, current: () => boolean) {
    const [branch, write] = createSignal("");
    const [base, setBase] = createSignal(r.base);
    const [folder, setFolder] = createSignal<string>();
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal<FormError>();
    const [suggesting, setSuggesting] = createSignal(false);
    const [suggested, setSuggested] = createSignal<{ model: string; error?: undefined } | { error: string; model?: undefined }>();
    const [note, setNote] = createSignal<SetupNote>({ kind: "loading" });
    const [skipSetup, setSkipSetup] = createSignal(false);
    const [trusting, setTrusting] = createSignal(false);
    const name = () => folder() ?? defaultFolder(branch().trim());
    const about = () => draft().trim() || branch().trim();
    let open = true, created = false, edits = 0, preview = 0;
    const active = () => open && !created && current();

    function setBranch(text: string) {
        edits++;
        setSuggested(undefined);
        if (error()?.field === "branch") setError(undefined);
        write(text);
    }
    async function suggest() {
        const text = about();
        if (!text || !active() || suggesting() || busy()) return;
        const at = edits;
        setSuggesting(true);
        setSuggested(undefined);
        if (error()?.field === "branch") setError(undefined);
        try {
            const got = await rpc.call("projects.suggestBranch", { path: r.cwd, text });
            if (active() && edits === at) {
                write(got.branch);
                setSuggested({ model: got.model });
            }
        } catch (e) {
            if (active() && edits === at) setSuggested({ error: (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200) });
        } finally {
            setSuggesting(false);
        }
    }

    async function loadSetup() {
        if (!active()) return;
        const request = ++preview;
        setNote({ kind: "loading" });
        try {
            const info = await rpc.call("scripts.setupInfo", { cwd: r.main });
            if (open && request === preview) setNote(setupNote(info));
        } catch (e) {
            if (open && request === preview) setNote({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        }
    }
    void loadSetup();
    const off = rpc.onEvent((e) => { if (e.type === "scripts.changed") void loadSetup(); });
    onCleanup(() => { open = false; off(); });

    /** Only an explicit click trusts a repository. Refreshing the preview never does. */
    async function trustRepository() {
        const n = note();
        if (!active() || busy() || trusting() || n.kind !== "untrusted") return;
        setTrusting(true);
        try {
            await rpc.call("projects.trust", { path: n.main, trust: true });
            await loadSetup();
        } catch (e) {
            setError(errorOf(e));
        } finally {
            setTrusting(false);
        }
    }

    // Freeze the preview and the fields before a trust round trip. The server
    // rechecks the id and command before handing the client a setup ticket.
    async function submit(trust?: string, location?: string) {
        const n = note();
        if (!active() || busy() || trusting() || n.kind === "loading") return;
        const b = branch().trim();
        if (!b) return void setError({ field: "branch", message: "Enter a branch name." });
        const setup = asksForSetup(n, skipSetup()) && n.kind === "runs" ? { id: n.script.id, command: n.script.command } : undefined;
        const params = {
            path: r.cwd, branch: b, base: base().trim() || undefined,
            ...(location !== undefined ? { location } : { folder: name() }),
            ...(setup ? { setup: true, setupScript: setup } : {}),
        };
        edits++;
        if (suggested()?.error) setSuggested(undefined);
        setError(undefined);
        setBusy(true);
        try {
            if (trust) await rpc.call("projects.trust", { path: trust, trust: true });
            if (!active()) return;
            const made = await rpc.call("projects.createWorktree", params);
            created = true;
            return made;
        } catch (e) {
            setError(errorOf(e));
        } finally {
            setBusy(false);
        }
    }
    return {
        branch, setBranch, base, setBase, setFolder, name, error, busy, submit,
        about, suggesting, suggested, suggest, note, skipSetup, setSkipSetup, trusting, trustRepository,
        preview: () => preview,
    };
}

export interface IgnoredFiles { names: string[]; total: number; confirm: string }
export type RemovalApproval = { confirm?: string; trust?: string };
export type RemovalChoice = RemovalApproval & { label: string };
export function removalChoice(path: string, error: FormError | undefined, ignored: IgnoredFiles | undefined, label = "Remove"): RemovalChoice {
    const trust = error?.code === "needs_trust" ? error.folder ?? path : undefined;
    return { label: trust ? "Trust and remove" : ignored ? "Delete them and remove" : label, trust, confirm: ignored?.confirm };
}
export function sameRemoval(now: RemovalChoice | undefined, shown: RemovalApproval | undefined) {
    return !!now && !!shown && now.trust === shown.trust && now.confirm === shown.confirm;
}

/** A second tap on the original button cannot agree to files the user hasn't seen yet. */
export function createWorktreeRemoval(rpc: Pick<Rpc, "call">, path: string, worktree: string, current: () => boolean, label = "Remove") {
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal<FormError>();
    const [ignored, setIgnored] = createSignal<IgnoredFiles>();
    const choice = () => removalChoice(path, error(), ignored(), label);
    let open = true, done = false;
    onCleanup(() => (open = false));
    async function submit(deleteIgnored?: string, trust?: string) {
        if (!open || done || busy() || !current() || !sameRemoval(choice(), { confirm: deleteIgnored, trust })) return false;
        setBusy(true);
        setError(undefined);
        try {
            if (trust) await rpc.call("projects.trust", { path: trust, trust: true });
            if (!open || !current()) return false;
            const result = await rpc.call("projects.removeWorktree", { path, worktree, deleteIgnored });
            if (!result.removed) {
                setIgnored({ names: result.ignored, total: result.total, confirm: result.confirm });
                return false;
            }
            done = true;
            return true;
        } catch (e) {
            setError(errorOf(e));
            return false;
        } finally {
            setBusy(false);
        }
    }
    return { busy, error, ignored, choice, submit };
}
