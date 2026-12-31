// One presentation of a plan, including a worktree that was made before its
// session could start. A retry must use that worktree and the selected base.
import { createResource, createSignal, onCleanup } from "solid-js";
import { IMPLEMENT_MODES, type ImplementMode, type ImplementPlanResult } from "@shared/protocol";
import { defaultFolder, worktreeParent } from "../../../src/util/worktree-path";
import { modeOn, modesFor } from "../../../src/permissions/mode-list";
import { basename } from "../lib/format";
import { errorOf, type FormError } from "../lib/worktree-form";
import { app, handleFor, machineOf, reportError, rpcFor, sameMachine, toast } from "./app";

export function createPlanForm(id: string, toolId?: string) {
    const link = rpcFor(id);
    const machine = machineOf(id);
    const at = app.activeId;
    let open = true, finished = false;
    onCleanup(() => { open = false; });
    const here = () => rpcFor(id) === link && machineOf(id) === machine;
    const current = () => open && here() && app.activeId === at;
    const [request] = createResource(() => link.call("session.planInfo", { id, toolId }));
    const info = () => request.error ? undefined : request();
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal<FormError>();
    const [made, setMade] = createSignal<ImplementPlanResult>();
    const [file, setFile] = createSignal<string>();
    const [exists, setExists] = createSignal<string>();
    const [name, setName] = createSignal<string>();
    const [from, setFrom] = createSignal<string>();
    const [choice, setChoice] = createSignal<ImplementMode>();
    const path = () => file() ?? info()?.savePath ?? "";
    const branch = () => name() ?? info()?.git?.branch ?? "";
    const base = () => from() ?? info()?.git?.base ?? "";
    // Its new session is on this one's model.
    const provider = () => handleFor(id)?.view.state.model?.provider;
    const modes = () => IMPLEMENT_MODES.filter((m) => modesFor(provider()).includes(m));
    // Sent as it was, not as shown: Auto is kept for a model that has it (modeOn).
    const picked = () => choice() ?? info()?.mode;
    const mode = () => { const m = picked(); return m && (modeOn(m, provider()) as ImplementMode); };
    const filename = () => basename(path().trim()) || basename(info()!.savePath);
    const inProject = () => inFolder(`${info()!.cwd.replace(/\/+$/, "")}/plans`);
    const inFolder = (folder: string) => `${folder.replace(/\/+$/, "")}/${filename()}`;
    const inHome = () => info()!.savePath.replace(/[^/]+$/, () => filename());
    const target = () => made()?.path ?? `${worktreeParent(info()!.git!.main)}/${defaultFolder(branch().trim())}`;
    const trust = () => {
        const e = error(), worktree = made();
        if (e?.code === "needs_trust") return e.folder ?? info()?.cwd;
        if (!worktree?.sessionId && worktree?.failed?.code === "needs_trust") return worktree.failed.folder ?? worktree.path;
    };
    const trustNote = () => {
        const folder = trust();
        const message = error()?.message ?? made()?.failed?.message;
        if (folder && !message?.includes(folder)) return `Trust ${folder} to continue.`;
    };
    const saveLabel = () => exists() ? "Replace" : "Save";
    const startLabel = () => trust() ? "Trust and continue" : made() ? "Start the session" : "Create and start";

    function editable() {
        if (!open || finished || busy()) return false;
        setError(undefined);
        return true;
    }
    function setPath(value: string) {
        if (!editable()) return;
        setExists(undefined);
        setFile(value);
    }
    function setBranch(value: string) { if (!made() && editable()) setName(value); }
    function setBase(value: string) { if (!made() && editable()) setFrom(value); }
    function setMode(value: ImplementMode) { if (IMPLEMENT_MODES.includes(value) && editable()) setChoice(value); }

    function check() {
        if (current()) return true;
        if (open) setError({ field: "general", message: "The session changed. Open the plan again." });
        return false;
    }
    function problem(e: unknown) {
        if (!current()) reportError(e);
        else setError(errorOf(e));
    }
    /** A Replace button must name the file it was shown for. A plain Save
     * never becomes Replace while its tap is on the way from the phone. */
    async function save(replace?: string) {
        const i = info(), dest = path().trim();
        if (!i || finished || busy() || !check() || replace !== exists()) return;
        if (!dest) {
            setError({ field: "location", message: "Enter where to save it." });
            return;
        }
        setBusy(true);
        setError(undefined);
        try {
            const r = await link.call("session.savePlan", { id, toolId: i.id, path: dest, replace: replace === dest });
            finished = true;
            if (current()) return r.path;
            toast("Saved the plan", "success");
        } catch (e) {
            if (current() && errorOf(e).code === "file_exists") setExists(dest);
            else problem(e);
        } finally {
            setBusy(false);
        }
    }

    async function start(approved?: string, resume?: string) {
        const i = info(), before = made();
        if (!i?.git || before?.sessionId || finished || busy() || !check() || approved !== trust() || resume !== before?.path) return;
        const b = before?.branch ?? branch().trim();
        if (!b) {
            setError({ field: "branch", message: "Enter a branch name." });
            return;
        }
        const params = { id, toolId: i.id, branch: b, base: base().trim() || undefined, mode: picked()!, resume: before?.path };
        setBusy(true);
        setError(undefined);
        try {
            if (approved) {
                await link.call("projects.trust", { path: approved, trust: true });
                if (!check()) return;
            }
            const result = await link.call("session.implementPlan", params);
            if (result.sessionId && here()) sameMachine(id, result.sessionId);
            if (result.failed || !result.sessionId) {
                if (current()) setMade(result);
                else reportError(new Error(`Worktree kept at ${result.path}. ${result.failed?.message ?? "The session couldn't start."}`));
                return;
            }
            finished = true;
            toast(`Implementing the plan on ${result.branch}`, "success");
            if (current()) return result.sessionId;
        } catch (e) {
            problem(e);
        } finally {
            setBusy(false);
        }
    }
    return {
        info, loadError: () => request.error && errorOf(request.error).message,
        busy, error, current, made, trust, trustNote, target, saveLabel, startLabel,
        path, setPath, inHome, inProject, inFolder, replace: exists, save,
        branch, setBranch, base, setBase, mode, modes, setMode, start,
        session: () => check() ? made()?.sessionId : undefined,
    };
}
