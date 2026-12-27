// Finishing a rewind after the files have been checked against the plan the user saw.
// The caller keeps the session reserved during file I/O and owns the transcript display.
import type { AutoClassifier } from "../permissions/classifier";
import type { AttachedPart, Message } from "../providers/types";
import type { ToolState } from "../tools/types";
import { displayPath } from "../util/files";
import type { Agent } from "./agent";
import { backendsIn, canonical, FileHistory, resetToolState, untrackedChangesNote } from "./checkpoints";
import { dropUndo, type FileRestorePlan, type FileRestoreResult } from "./rewind-files";
import type { Session } from "./session";
import type { TurnSnapshots } from "./turn-snapshots";

interface Owner {
    session: Session;
    agent?: Agent;
    toolState: ToolState;
    classifier: AutoClassifier;
}

/** A pasted attachment can have its only copy on the message being removed. */
export function rewindAttachments(message: Message | undefined): AttachedPart[] {
    return message?.role === "user" ? message.content.filter((p): p is AttachedPart => p.type === "image" || p.type === "file") : [];
}

/** A file changed under the model. Forget its read even when it used another spelling of the path. */
function restoredFiles(owner: Owner, cwd: string, result: FileRestoreResult) {
    const root = canonical(cwd);
    const rel = (path: string) => displayPath(path, root);
    const reads = owner.toolState.fileState;
    const changed = new Set(result.done);
    if (changed.size) for (const path of reads.keys()) if (changed.has(canonical(path))) reads.delete(path);
    return { restored: result.done.map(rel), failed: result.failed.map(({ path, error }) => ({ path: rel(path), error })) };
}

export function finishUndo(owner: Owner, cwd: string, result: FileRestoreResult) {
    const files = restoredFiles(owner, cwd, result);
    if (files.restored.length) owner.agent?.addReminder(`The user undid a file restore (/rewind): these files are back as they were before it. Read them again before editing them:\n${files.restored.map((p) => `- ${p}`).join("\n")}`);
    return files;
}

interface Rewind {
    cwd: string;
    index: number;
    plan: FileRestorePlan;
    snapshots?: TurnSnapshots;
    conversation: boolean;
    /** Absent for a conversation-only rewind. */
    files?: FileRestoreResult;
}

export function finishRewind(owner: Owner, { cwd, index, plan, snapshots, conversation, files }: Rewind) {
    const { session, agent } = owner;
    const { restored, failed } = files ? restoredFiles(owner, cwd, files) : { restored: [], failed: [] };
    if (restored.length && !files?.undo) dropUndo(FileHistory.for(session)?.dir);
    // A failed restore keeps the prompt and its history so the user can try again.
    const rewound = conversation && !failed.length;
    let from: number | undefined;
    if (rewound) {
        const messages = session.messages;
        const backends = backendsIn(messages, index);
        // A command can lack its own checkpoint. Look for the first removed turn that has one.
        for (let i = index; i < messages.length; i++) {
            const m = messages[i]!;
            if (m.role === "user" && m.meta?.checkpoint !== undefined) {
                from = m.meta.checkpoint;
                break;
            }
        }
        if (agent) agent.rewind(index);
        else {
            session.rewind(index);
            resetToolState(owner.toolState, session.messages);
            owner.classifier.clearCache();
        }
        if (from !== undefined) snapshots?.rewound(from);
        const kept = files ? plan.skipped : [...plan.items, ...plan.skipped];
        if (kept.length) {
            const root = canonical(cwd);
            agent?.addReminder(`The user rewound the conversation to an earlier point (/rewind), but these files weren't restored and still have changes made after that point:\n${kept.map((it) => `- ${displayPath(it.path, root)}`).join("\n")}`);
        }
        if (backends.length && !(files && plan.whole)) agent?.addReminder(untrackedChangesNote(backends, restored));
    } else if (restored.length) {
        agent?.addReminder(`The user restored these files to how they were before an earlier prompt (/rewind), undoing the changes made to them since. Read them again before editing them:\n${restored.map((p) => `- ${p}`).join("\n")}`);
    }
    return { restored, failed, rewound, from, undo: files?.undo };
}
