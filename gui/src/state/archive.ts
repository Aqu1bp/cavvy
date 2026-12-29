// One dialog on Mac, one sheet on iPhone. Every tap names what the person saw.
import { createSignal, onCleanup } from "solid-js";
import { machine } from "../lib/platform";
import { errorOf, removalChoice, sameRemoval, type FormError, type IgnoredFiles, type RemovalApproval } from "../lib/worktree-form";
import { linkFor, machineOf, reportError, rpc } from "./app";
import { archivedWithWorktree } from "./actions";
import { archiveRequest, setArchiveRequest, type ArchiveRequest } from "./ui";

export function createArchiveForm(r: ArchiveRequest) {
    const [busy, setBusy] = createSignal<"only" | "remove">();
    const [error, setError] = createSignal<FormError>();
    const [ignored, setIgnored] = createSignal<IgnoredFiles>();
    let open = true;
    onCleanup(() => (open = false));
    const current = () => open && archiveRequest() === r;
    const close = () => { if (current() && !busy()) setArchiveRequest(undefined); };
    const removal = () => r.offer.removable && r.offer.worktree
        ? removalChoice(r.offer.worktree.path, error(), ignored(), "Archive and remove worktree")
        : undefined;
    const check = () => {
        if (!current()) return false;
        if (machineOf(r.id) === r.on) return true;
        throw new Error("The session moved. Open it again.");
    };
    const submit = async (how: "only" | "remove", shown?: RemovalApproval) => {
        if (!current() || busy()) return;
        if (how === "remove" && !sameRemoval(removal(), shown)) return;
        setBusy(how);
        setError(undefined);
        try {
            if (!check()) return;
            if (how === "only") {
                await rpc.call("session.archive", { id: r.id, archived: true });
                if (current()) setArchiveRequest(undefined);
                archivedWithWorktree(r.id, { archived: true, removed: false, kept: r.offer.reason ?? "you chose Archive only." }, r.on);
                return;
            }
            if (shown?.trust) {
                // An unopened session can be on another machine. Trust names a path, not a session.
                const link = r.on === machine ? rpc : await linkFor(r.on);
                if (!check()) return;
                await link.call("projects.trust", { path: shown.trust, trust: true });
                if (!check()) return;
            }
            const result = await rpc.call("session.archive", { id: r.id, archived: true, removeWorktree: true, deleteIgnored: shown?.confirm });
            if (!result) return;
            if (!result.archived) {
                if (current()) setIgnored({ names: result.ignored, total: result.total, confirm: result.confirm });
                return;
            }
            if (current()) setArchiveRequest(undefined);
            archivedWithWorktree(r.id, result, r.on);
        } catch (e) {
            if (!current()) return reportError(e);
            const problem = errorOf(e);
            if (problem.code === "needs_trust") {
                const folder = problem.folder ?? r.offer.worktree?.path;
                if (folder && !problem.message.includes(folder)) problem.message += ` (${folder})`;
            }
            setError(problem);
        } finally {
            setBusy(undefined);
        }
    };
    return {
        busy, error, ignored, removal, close,
        only: () => submit("only"),
        remove: (shown: RemovalApproval) => submit("remove", shown),
        explanation: () => !r.offer.removable ? r.offer.reason : ignored() ? undefined : "Removal is permanent. A worktree with uncommitted changes stays.",
    };
}
