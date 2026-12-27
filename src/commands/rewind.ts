// /rewind (also esc esc on an empty prompt): go back to before one of the
// session's prompts, restoring the files changed since then (rewind-files.ts),
// the conversation, or both. `/rewind undo` puts back the files the last
// restore changed.

import type { App } from "../ui/app";
import { SelectDialog } from "../ui/dialogs";
import { theme, truncate } from "../ui/ansi";
import { backendsIn, canonical, FileHistory, rewindTargets } from "../agent/checkpoints";
import { changedBy, lastUndo, planFileRestore, restoreFiles, undoRestore, type FileRestoreItem, type FileRestoreResult } from "../agent/rewind-files";
import { finishRewind, finishUndo, rewindAttachments } from "../agent/rewind";
import { changedLabel, losesEdits, restoreAction, rewindChoices, rewindPrompt, rewindWarnings, type RewindChoice } from "../agent/rewind-options";
import { TurnSnapshots } from "../agent/turn-snapshots";
import { beforeFork } from "../agent/fork";
import { APP_TITLE } from "../config/paths";
import { assistantText, textOf, type Message } from "../providers/types";
import { displayPath } from "../util/files";

const SHOWN = 10;

function preview(text: string, max: number): string {
    return truncate(rewindPrompt(text), max);
}

function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function fileLine(rel: (p: string) => string, it: FileRestoreItem): string {
    const what = restoreAction(it.action).toLowerCase().padEnd(7);
    return `  ${theme.muted(what)} ${rel(it.path)}${it.outside ? theme.warning(` (changed outside ${APP_TITLE})`) : ""}`;
}

function listed(lines: string[]): string[] {
    return lines.length > SHOWN ? [...lines.slice(0, SHOWN), theme.muted(`  … and ${lines.length - SHOWN} more`)] : lines;
}

function lastReply(messages: Message[]): string {
    const answer = assistantText(messages).trim();
    if (answer) return answer;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.role === "assistant" && textOf(m).trim()) return assistantText(messages.slice(0, i + 1)).trim();
    }
    return "";
}

/** The turn snapshots files are restored from: only in a trusted folder, where they're recorded. */
function snapshotsOf(app: App): TurnSnapshots | undefined {
    return app.init?.trusted ? (app.agent?.turnSnapshots ?? TurnSnapshots.for(app.session, app.toolState.projectRoot)) : undefined;
}

// The terminal can switch sessions while the files are being written.
function ownerOf({ session, agent, toolState, classifier, cwd }: App) {
    return { session, agent, toolState, classifier, cwd };
}

async function undoLastRestore(app: App) {
    const snapshots = snapshotsOf(app);
    const id = lastUndo(snapshots);
    if (!id) {
        app.notice("There's no file restore to undo.");
        return;
    }
    if (app.busy) {
        app.notice("Wait for the response to finish, or stop it.", "warn");
        return;
    }
    try {
        const owner = ownerOf(app);
        const result = await undoRestore(snapshots, id, FileHistory.for(owner.session));
        const { restored, failed } = finishUndo(owner, owner.cwd, result);
        if (restored.length) app.print(["", `${theme.success("✔")} Put back ${plural(restored.length, "file")} as ${restored.length === 1 ? "it was" : "they were"} before the restore`, ...listed(restored.map((p) => theme.muted(`  ${p}`)))]);
        for (const f of failed) app.notice(`Couldn't put back ${f.path}: ${f.error}`, "error");
    } catch (e) {
        app.notice((e as Error).message, "error");
    }
}

export async function rewindCommand(app: App, args = "") {
    if (args.trim() === "undo") return undoLastRestore(app);
    // The turn just answered is recorded a moment after its reply: waited for before the session is read, so the list
    // counts it and is the session's that's open once it's in.
    await snapshotsOf(app)?.settledSoon();
    const session = app.session;
    const messages = session.messages;
    const compacted = messages[0]?.role === "user" && messages[0].meta?.kind === "summary";
    const targets = rewindTargets(messages).reverse();
    if (!targets.length) {
        app.notice(compacted ? "Nothing to rewind to: the earlier prompts were summarized by /compact." : "Nothing to rewind to yet.");
        return;
    }
    const history = FileHistory.for(app.session);
    const snapshots = snapshotsOf(app);
    const undoable = !!lastUndo(snapshots);
    const header: string[] = [];
    if (compacted) header.push(theme.muted("Prompts from before the last /compact can't be rewound to."));
    if (history?.unsaved) header.push(theme.warning(`File history couldn't be saved (${history.unsaved}), so it will be lost when this session ends.`));
    const pick = (await app.showDialog(
        new SelectDialog<number>({
            title: "Rewind to before which prompt?",
            header,
            items: [
                ...(undoable ? [{ label: "Undo the last file restore", value: -1, description: "put the files back as they were" }] : []),
                ...targets.map((t, i) => ({ label: preview(t.text, 70), value: i, description: changedLabel({ ...changedBy(snapshots, history, t.checkpoint), backends: t.backends, forked: beforeFork(app.session.meta, messages[t.index], t.index) }) || "no file changes" })),
            ],
            numbers: true,
            maxRows: 12,
        }),
    )) as number | undefined;
    if (pick === undefined) return;
    // Shown after another dialog that switched sessions (/resume's, opened during the wait): that list isn't this session's.
    if (app.session !== session) return void app.notice("The session changed since this was shown; nothing was rewound.", "warn");
    if (pick === -1) return undoLastRestore(app);
    const target = targets[pick]!;
    const chosen = messages[target.index];
    const count = app.session.messageCount;
    const attachments = rewindAttachments(chosen);

    const plan = await planFileRestore({ snapshots, history, checkpoint: target.checkpoint });
    const backends = backendsIn(messages, target.index);
    const restore = plan.items;
    const skipped = plan.skipped;
    // History paths are real paths; show them against the real working folder.
    const root = canonical(app.cwd);
    const rel = (p: string) => displayPath(p, root);
    const lines = [theme.muted("> ") + preview(target.text, 200), ""];
    const forked = beforeFork(app.session.meta, chosen, target.index);
    const tracked = plan.whole || (!!history && target.checkpoint !== undefined);
    const warnings = rewindWarnings({ ...plan, tracked, forked, backends, restore }, "above");
    if (warnings.forked) lines.push(theme.warning(warnings.forked));
    if (attachments.some((a) => a.type === "file")) lines.push(theme.warning("Rewind in the app to keep file attachments."));
    if (warnings.refused) lines.push(theme.warning(warnings.refused));
    if (!tracked) lines.push(theme.muted("File changes from then weren't tracked, so only the conversation can be restored."));
    else if (restore.length) {
        lines.push(plan.whole ? `${plural(restore.length, "file")} changed since then:` : `${APP_TITLE} changed ${plural(restore.length, "file")} since then:`);
        lines.push(...listed(restore.map((it) => fileLine(rel, it))));
    } else lines.push(theme.muted(skipped.length ? "No other file changes to undo." : plan.whole ? "No files changed since then." : forked ? `${APP_TITLE} hasn't changed any files in this session since the fork.` : `${APP_TITLE} hasn't changed any files since then.`));
    if (skipped.length) {
        lines.push(theme.warning(`Can't be restored:`));
        lines.push(...listed(skipped.map((it) => theme.warning(`  ${rel(it.path)} (${it.reason})`))));
    }
    if (warnings.backends) lines.push(theme.warning(warnings.backends));
    if (warnings.shell) lines.push(theme.subtle(warnings.shell));

    type Choice = RewindChoice["value"] | "cancel";
    const noCode = !restore.length;
    const choice = (await app.showDialog(
        new SelectDialog<Choice>({
            title: "Rewind to before this prompt?",
            header: lines,
            items: [
                ...rewindChoices.map(({ label, value, code }) => ({ label, value, disabled: code && noCode })),
                { label: "Cancel", value: "cancel" },
            ],
            numbers: true,
        }),
    )) as Choice | undefined;
    if (!choice || choice === "cancel") return;
    const { code, conversation } = rewindChoices.find((c) => c.value === choice)!;
    if (code && noCode) return;

    // What Undo can't put back is asked about first.
    const outside = restore.filter(losesEdits);
    if (code && outside.length) {
        const ok = await app.showDialog(
            new SelectDialog<boolean>({
                title: `Overwrite changes made outside ${APP_TITLE}?`,
                header: [
                    theme.warning(`These files changed after ${APP_TITLE} last wrote them (by you, another program or a shell command). Restoring them loses those changes:`),
                    ...listed(outside.map((it) => `  ${rel(it.path)}`)),
                ],
                items: [
                    { label: "Restore them anyway", value: true },
                    { label: "Cancel", value: false },
                ],
                numbers: true,
                color: theme.warning,
            }),
        );
        if (ok !== true) return;
    }
    const current = () => !app.busy && app.session === session && session.messages[target.index] === chosen && session.messageCount === count;
    if (!current()) {
        app.notice("The conversation changed in the meantime; nothing was rewound.", "warn");
        return;
    }

    const owner = ownerOf(app);
    let files: FileRestoreResult | undefined;
    if (code) {
        try {
            files = await restoreFiles(plan);
        } catch (e) {
            app.notice((e as Error).message, "error");
            return;
        }
    }
    const same = current();
    const { restored, failed, rewound, undo } = finishRewind(owner, { cwd: owner.cwd, index: target.index, plan, snapshots, conversation: same && conversation, files });
    if (restored.length) app.print(["", `${theme.success("✔")} Restored ${plural(restored.length, "file")} to how ${restored.length === 1 ? "it was" : "they were"} before that prompt`, ...listed(restored.map((p) => theme.muted(`  ${p}`)))]);
    for (const f of failed) app.notice(`Couldn't restore ${f.path}: ${f.error}`, "error");
    if (!same) return void app.notice("The conversation changed while restoring files. It wasn't rewound.", "warn");
    if (undo) app.notice("Undo it with /rewind undo");
    if (conversation && !rewound) app.notice("The conversation wasn't rewound, since not every file could be restored. Run /rewind again to retry.", "warn");
    if (rewound) {
        app.lastResponse = lastReply(app.session.messages);
        const next = app.editor.text && app.editor.capture();
        app.editor.set("");
        app.editor.insertSaved({ text: target.text, attachments });
        if (next) app.editor.restore([next], true);
        app.print(["", `${theme.success("✔")} Rewound the conversation to before that prompt. It's back in the input box to edit and send.`]);
    }
}
