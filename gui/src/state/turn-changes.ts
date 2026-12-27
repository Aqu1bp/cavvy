import { createEffect, createMemo, createResource, createSignal, untrack } from "solid-js";
import type { AgentRun, FileDiff as Diff, Turn, TurnPlace } from "@shared/protocol";
import { agentProvider } from "../lib/agent-marks";
import { editInFolder } from "../lib/edit-folder";
import { firstChangedLine } from "../lib/format";
import { cardShape, incompleteLine, placeRows, sharedLine, workers, type OwnPlace } from "../lib/turn-places";
import { app, handleFor, handleVersion, loadTurn } from "./app";
import { changedOutside, fetchGitChanges, gitRefreshGen, lastEnded, sessionReadReady, type GitView } from "./changes";
import { prefs } from "./prefs";

/** `pathToken`: the name hides a registered value (GitFileDiff.pathToken): reviewed and opened by it. */
export type Changed = { path: string; status: Diff["status"]; added: number; removed: number; line?: number; pathToken?: string; since?: "changed" | "gone"; /** Moved: its old name. */ from?: string; change?: string };

/** What a finished turn changed, file by file (its edits' diffs, added up), with where the first edit landed. */
export function turnChanges(t: Turn): Changed[] {
    const files = new Map<string, Changed>();
    for (const b of t.blocks) {
        if (b.t !== "tool" || b.status !== "ok" || !b.diff) continue;
        const f = files.get(b.diff.path) ?? { path: b.diff.path, status: b.diff.status, added: 0, removed: 0, line: firstChangedLine(b.diff) };
        f.added += b.diff.added;
        f.removed += b.diff.removed;
        files.set(b.diff.path, f);
    }
    return [...files.values()];
}

export const FILES_SHOWN = 6;

const recordedTurns = new Map<string, GitView>();
const RECORDED_KEPT = 400;

/** `branch`: the session's own folder's, for its row when the turn worked in other places too. */
export type ChangesProps = { turn: Turn; cwd: string; branch?: string; sessionId: string; busy: boolean; agents?: AgentRun[]; provider?: string };

/** Only a place summed up has something to review: one whose summary failed would open its whole branch. */
export const reviewable = (place: TurnPlace) => Boolean(place.from || place.base);

/** What a finished turn's changes card says, worked out from its snapshot and its edits (the phone shows the same: mobile/core). */
export function changesOf(p: ChangesProps) {
    const [again, setAgain] = createSignal(0);
    /**
     * It lists work committed on a branch the folder then left: whether the folder has it now is read again as each
     * later turn ends, as This session is, and when the folder may have changed behind the session's back
     * (changedOutside), as its Turn N is: the card and Turn N say the same.
     */
    const [left, setLeft] = createSignal(false);
    const snapshotKey = createMemo(() => {
        const t = p.turn.snapshotId, h = handleFor(p.sessionId);
        return t === undefined || (h && !sessionReadReady(h)) ? undefined : `${p.sessionId}\0${t}\0${h?.epoch ?? handleVersion()}\0${+prefs.reviewIgnoreWhitespace}\0${gitRefreshGen()}\0${left() && h ? `${lastEnded(h.view.turns) ?? ""}:${changedOutside()}` : ""}\0${again()}`;
    });
    const [snapshot] = createResource(snapshotKey, (asked, was: { value?: { asked: string; view: GitView } }) => {
        const key = asked.slice(0, asked.lastIndexOf("\0"));
        const kept = recordedTurns.get(key);
        if (kept) return { asked, view: kept };
        const [id, t] = key.split("\0");
        return fetchGitChanges(id!, "turn", undefined, undefined, +t!, undefined, undefined, { summary: true }).then((view) => {
            if (!view.error && !view.incomplete) {
                recordedTurns.set(key, view);
                if (recordedTurns.size > RECORDED_KEPT) recordedTurns.delete(recordedTurns.keys().next().value!);
            }
            // A failed answer doesn't take the place of what the same turn's card showed.
            return { asked, view: view.error && was.value?.asked.startsWith(`${id}\0${t}\0`) ? was.value.view : view };
        });
    });
    // What it last said stays while it's asked again (its server away, a refresh), and when that fails: the card doesn't come and go.
    const recorded = () => (snapshot()?.asked.startsWith(`${p.sessionId}\0${p.turn.snapshotId}\0`) ? snapshot()!.view : undefined);
    createEffect(() => {
        const r = recorded();
        if (r && !r.error) setLeft(r.files.some((f) => f.since !== undefined || f.pieces !== undefined));
    });
    // Once, with the session idle: whether the answer came before or after it went idle.
    createEffect(() => {
        if (!p.busy && recorded()?.incomplete && untrack(again) === 0) setAgain(1);
    });
    const ok = () => {
        const r = recorded();
        return r?.repo && r.turnId === p.turn.snapshotId && !r.error ? r : undefined;
    };
    // The turn's own edits in this folder: another worktree's row has its own, and one outside both isn't the project's.
    const edits = createMemo(() => {
        const others = (ok()?.places ?? []).map((w) => w.path);
        return turnChanges(p.turn).filter((f) => editInFolder(f.path, p.cwd, others, app.hello?.homeDir));
    });
    /**
     * The snapshot was read and found nothing where the turn's edits wrote, and may not have read them (a file Git
     * ignores): they're shown from the edits themselves, with no view of them to review, so a file opens in the editor.
     * Where it read them all (editsSeen), nothing is what they left: an edit and its undo.
     */
    const editsOnly = () => {
        const r = ok();
        return !!r?.snapshotAvailable && !r.files.length && !r.more && edits().length > 0 && !r.editsSeen;
    };
    // The snapshot's files, unless only the edits can say what the turn did.
    const snapshotDiff = () => !!ok()?.snapshotAvailable && !editsOnly();
    // None until the snapshot's answer is in: drawn from the edits first, the card would come and go for an edit and its
    // undo, and change its counts for the rest. A turn with no snapshot (ids start at 1), or an error for answer: the edits.
    const files = (): (Changed & { at?: number })[] => (snapshotDiff() ? ok()!.files : recorded() || !p.turn.snapshotId ? edits() : []);
    const total = () => files().reduce((a, f) => ({ added: a.added + f.added, removed: a.removed + f.removed }), { added: 0, removed: 0 });
    // The other worktrees the turn worked in (sub-agents' own, one it entered): with its own folder, the card's places.
    const places = () => (ok()?.places ?? []).filter((w) => w.files !== 0);
    // Who worked where is read from each one's calls: a turn sent folded hasn't all of them (long commands), nor its
    // sub-agents' steps. Asked for when there's more than its own folder to say it of.
    createEffect(() => {
        if (places().length && p.turn.folded) void loadTurn(handleFor(p.sessionId), p.turn.id);
    });
    const own = createMemo<OwnPlace | undefined>(() => (files().length ? { files: files().length + (snapshotDiff() ? ok()?.more ?? 0 : 0), ...total() } : undefined));
    const shape = () => cardShape(own(), places());
    const rows = createMemo(() => placeRows(own(), places()));
    const who = createMemo(() => workers(places(), { turnId: p.turn.id, agents: p.agents, blocks: p.turn.blocks, home: app.hello?.homeDir, provider: (a) => agentProvider(a, p.provider, p.agents), own: p.provider }));
    const incomplete = () => {
        const r = ok();
        return r && (r.incomplete || r.notes?.length) ? incompleteLine(r.notes, !!r.incomplete) : undefined;
    };
    /** What it changed isn't known, and it ran something that may have: a reply alone has no card. */
    const cut = () => ok() && !snapshotDiff() && p.turn.blocks.some((b) => b.t === "tool" && b.status !== "denied");
    // Where others in this app worked too while the turn ran a command there: some of the files may be theirs.
    const shared = () => sharedLine(places(), (id) => [...app.sessions, ...app.archived].find((s) => s.id === id)?.title, snapshotDiff() ? ok()?.others : undefined);
    return [ok, editsOnly, snapshotDiff, files, total, places, own, shape, rows, who, incomplete, shared, cut] as const;
}
