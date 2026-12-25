// The Undo of a rewind's files, loaded when it's first asked for.
import { plural } from "@words/format";
import { rpcFor } from "./app";
import { toast } from "./toasts";
import { refreshGitChanges } from "./changes";

/** Put back the files a rewind restored (`undo` from its result; without it, the session's last restore). */
export async function undoRestore(sid: string, undo?: string): Promise<boolean> {
    try {
        const r = await rpcFor(sid).call("session.rewindUndo", { id: sid, ...(undo ? { undo } : {}) });
        refreshGitChanges();
        for (const f of r.failed) toast(`Couldn't put back ${f.path}: ${f.error}`, "error");
        if (r.restored.length) toast(`Put back ${plural(r.restored.length, "file")}`, "success");
    } catch (e) {
        // Nothing to undo, or a response running: a note, not an error to copy.
        toast(e instanceof Error ? e.message : String(e), "warn");
    }
    // A failure keeps the toast's Undo, to try again.
    return true;
}
