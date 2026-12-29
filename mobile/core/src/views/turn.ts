// Each turn has its own view of the shared layout. A word in the live turn sends only that turn.

import { createComputed, createMemo, on } from "solid-js";
import type { Block, TextBlock, ToolBlock, Turn, TurnPlace } from "@shared/protocol";
import type { Item } from "../../../../gui/src/lib/activity";
import { END_TEXT, sameLog, stoppedText, turnItems, wakeNotice, workLog } from "../../../../gui/src/lib/turn-layout";
import { changesOf, FILES_SHOWN, reviewable } from "../../../../gui/src/state/turn-changes";
import { formatSize } from "../../../../gui/src/lib/attachments";
import { basename, plural, promptTime, shortPrompt } from "../../../../gui/src/lib/format";
import { createLiveLine, stepOf, workedLabel, workSegments } from "../../../../gui/src/lib/live-line";
import { hasErrorCard, onlyLimit, quietWake } from "../../../../src/transcript/notices";
import { commandLead } from "../../../../gui/src/lib/commands";
import { sentTags } from "../../../../gui/src/lib/message-tags";
import { linesLabel, splitComments } from "../../../../src/transcript/review-comments";
import { placeName, placesTotal, placeSub } from "../../../../gui/src/lib/turn-places";
import { forkAnchor } from "../../../../gui/src/lib/fork";
import { handleFor, loadTurn } from "../../../../gui/src/state/app";
import { prefs } from "../../../../gui/src/state/prefs";
import { isOpen, setOpen } from "../folds";
import { pace } from "../pace";
import { here, itemRows, liveStep, peerRow, runRows, saidLive, type Row, type Where } from "../rows";
import { homeIn } from "../paths";
import { asides } from "../composer";
import { fromBefore } from "../saved";
import { watchTurns } from "../turns";
import { view } from "../view";

/** Sessions whose reader is reading up from the end: a turn that finishes keeps its work open, so nothing they read moves. */
const readingUp = new Set<string>();
export const setReadingUp = (session: string, on: boolean) => void (on ? readingUp.add(session) : readingUp.delete(session));
export const workKey = (turn: string) => `work:${turn}`;

/** A message as it reads: its tags without their quotes, and where they are (UTF-16), with the "/name" of one that ran as a command. */
export function tagged(text: string, said: readonly string[] = [], command?: boolean): { text: string; tags?: [number, number][] } {
    const lead = command ? commandLead(text).length : 0;
    if (!lead && !text.includes("@")) return { text };
    let out = "", from = 0;
    const tags: [number, number][] = lead ? [[0, lead]] : [];
    for (const t of sentTags(text, said)) {
        out += text.slice(from, t.start);
        tags.push([out.length, out.length + t.name.length + 1]);
        out += `@${t.name}`;
        from = t.end;
    }
    return tags.length ? { text: out + text.slice(from), tags } : { text };
}

function promptOf(session: string, t: Turn): Record<string, unknown> | undefined {
    const p = t.prompt;
    if (!p || quietWake(p)) return undefined;
    if (p.from) return { peer: peerRow({ session }, { id: `${t.id}:prompt`, from: p.from, text: p.text }) };
    if (p.wake) return undefined;
    const { text: written, comments } = splitComments(p.text);
    const shell = written.startsWith("!");
    const { text, tags } = shell ? { text: written, tags: undefined } : tagged(written, t.blocks.flatMap((b) => (b.t === "notice" ? [b.text] : [])), p.command);
    return {
        text: shell ? text.slice(1) : text, tags, copy: tags && written, shell: shell || undefined, short: (shortPrompt(text) && !comments.length) || undefined,
        long: text.split("\n").length > 14 || text.length > 1400 || undefined, steered: p.steered || undefined, scheduled: p.scheduled,
        images: p.images ? { n: p.images, key: p.imagesKey, sizes: p.imageSizes, pos: t.pos } : undefined,
        files: p.files?.map((f) => ({ name: f.name, size: f.from === "side-chat" && f.lines !== undefined ? plural(f.lines, "line") : formatSize(f.size) })),
        comments: comments.length ? comments.map((c) => ({ path: c.path, at: `${c.path.split("/").pop()}:${linesLabel(c)}`, text: c.text })) : undefined,
        // A side chat isn't rewound: that's its session's.
        rewind: p.index != null && !t.archived && !asides.has(session) ? p.index : undefined,
    };
}

const split = (path: string, cwd: string) => {
    const rel = cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
    const cut = rel.lastIndexOf("/");
    return { dir: cut >= 0 ? rel.slice(0, cut + 1) : undefined, name: rel.slice(cut + 1) };
};

/** The changes card, as the window's: its files, another worktree's, or a row for each place the turn worked in. */
function changesCard(c: ReturnType<typeof changesOf>, t: Turn, cwd: string, branch?: string): Row | undefined {
    const [ok, editsOnly, snapshotDiff, filesOf, total, placesOf, own, shapeOf, rowsOf, who, incompleteOf, shared, cutOf] = c;
    const files = filesOf();
    const aside = ok()?.setAside;
    const incomplete = incompleteOf();
    const cut = cutOf();
    if (!own() && !placesOf().length && !cut && !aside) return undefined;
    const row: Row = { k: "changes", id: `${t.id}:changes`, notes: [aside, shared(), incomplete?.text].filter(Boolean) };
    const shape = shapeOf();
    const scope = { scope: snapshotDiff() ? "turn" : "uncommitted", turn: snapshotDiff() ? t.snapshotId : undefined };
    if (shape === "files" && (own() || cut)) {
        row.title = own() ? plural(own()!.files, "changed file") : "Changes not recorded";
        // Not known what changed: the title says it all.
        if (!own()) row.notes = [];
        if (files.length) Object.assign(row, { add: total().added, del: total().removed });
        // Nothing to review where only the edits say what changed: a file opens itself.
        row.review = editsOnly() ? undefined : scope;
        row.files = files.map((f) => ({ path: f.path, token: f.pathToken, ...split(f.path, cwd), add: f.added, del: f.removed, line: f.line ?? f.at, tag: f.status === "added" ? "new" : f.status === "deleted" ? "deleted" : f.change === "renamed" && f.from ? "renamed" : undefined, since: f.since === "gone" ? "not in folder" : f.since ? "changed since" : undefined }));
        row.shown = FILES_SHOWN;
    } else if (shape === "worktree") {
        const w = placesOf()[0]!;
        row.title = `${w.files !== undefined ? plural(w.files, "changed file") : "Changes"} in ${w.main ? "the main checkout" : "another worktree"}`;
        if (w.files !== undefined) Object.assign(row, { add: w.added, del: w.removed });
        row.branch = w.branch ?? basename(w.path);
        row.review = reviewable(w) ? { worktree: w.path, turn: w.from ? t.snapshotId : undefined } : undefined;
        row.files = (w.top ?? []).map((f) => ({ path: f.path, token: f.pathToken, ...split(f.path, ""), add: f.added, del: f.removed, tag: f.change === "added" ? "new" : undefined }));
        row.more = Math.max(0, (w.files ?? 0) - (w.top?.length ?? 0)) || undefined;
    } else if (shape === "places") {
        const rows = rowsOf();
        const all = placesTotal(rows);
        Object.assign(row, { title: `Changes in ${rows.length} places`, sub: plural(all.files, "file"), add: all.added, del: all.removed });
        row.places = rows.map((r) => ({
            own: r.own || undefined, name: r.own ? "This folder" : placeName(r.place as TurnPlace), sub: r.own ? branch : placeSub(r.place as TurnPlace), files: r.place.files !== undefined ? plural(r.place.files, "file") : undefined, add: r.place.added, del: r.place.removed,
            who: r.own ? [] : (who().get(r.place.path) ?? []).map((w) => ({ label: w.label, provider: w.provider })),
            review: r.own ? (editsOnly() ? undefined : scope) : reviewable(r.place as TurnPlace) ? { worktree: r.place.path, turn: (r.place as TurnPlace).from ? t.snapshotId : undefined } : undefined,
        }));
    } else row.title = "No changed files";
    return row;
}

/** What the turn said, for Copy. */
export const replyOf = (session: string, turn: string) =>
    (handleFor(session)?.view.turns.find((t) => t.id === turn)?.blocks ?? []).filter((b): b is TextBlock => b.t === "text").map((b) => b.text).join("\n\n");

view<{ session: string; turn: string }>("turn", (p) => {
    const session = p.session;
    // Deleted while it's on screen: it's shown as it was until the screen is left.
    const h = createMemo<ReturnType<typeof handleFor>>((had) => handleFor(session) ?? had);
    const turns = watchTurns(h);
    const at = createMemo(() => turns()?.positions().get(p.turn) ?? -1);
    const turn = createMemo<Turn | undefined>((had) => (at() >= 0 ? h()!.view.turns[at()] : had));
    const state = () => h()!.view.state;
    const last = createMemo(() => at() >= 0 && at() === h()!.view.turns.length - 1);
    const held = createMemo(() => turns()?.held().has(p.turn) ?? false);
    const running = () => turn()?.status === "running";
    const foldable = createMemo(() => Boolean(turn()) && !running() && !held());
    const items = createMemo((): Item[] => {
        const t = turn();
        if (!t) return [];
        // Find and Swift use one prompt id per turn, even when a wake is folded into its work.
        return turnItems(t, last(), wakeNotice(t.prompt, t.id + ":prompt"));
    });
    const segs = createMemo(() => workSegments(items()));
    // (Kept from before, it may be long over: said again once its machine has answered.)
    const live = createMemo(() => running() && last() && state().busy && !fromBefore(session));
    const line = createLiveLine(() => live() ? turn()!.blocks : undefined, () => ({
        activity: state().activity, interactions: state().interactions, showThinking: prefs.showThinking,
        cwd: state().cwd, home: homeIn(state().cwd), rowsLive: turns()?.rowsLive(),
    }));
    const key = workKey(p.turn);
    // Its reader is up in it as it ends: what they read stays where it is.
    createComputed(on(foldable, (now, was) => { if (was === false && now && readingUp.has(session)) setOpen(session, key, true); }));
    // Held apart from the rows: it asks the server, and lives as long as the turn is over.
    const changes = createMemo(() => (foldable() && !turn()!.archived && !turn()!.imported ? changesOf({ get turn() { return turn()!; }, get cwd() { return state().cwd; }, get branch() { return state().branch; }, sessionId: session, get busy() { return state().busy; }, get agents() { return h()!.view.agents; }, get provider() { return state().model?.provider; } }) : undefined));

    const lastText = () => {
        const blocks = turn()?.blocks ?? [];
        for (let i = blocks.length - 1; i >= 0; i--) {
            const b = blocks[i]!;
            if (b.t === "text") return b.id;
            if (b.t === "tool") return undefined;
        }
    };
    const writing = createMemo(() => (live() && state().activity?.label === "Writing" ? lastText() : undefined));
    const paced = pace((id) => turn()?.blocks.find((b): b is TextBlock => b.id === id && b.t === "text")?.text ?? "", (id) => writing() === id);

    const thought = createMemo(() => {
        const end = turn()?.blocks.at(-1);
        return line()?.kind === "think" && end?.t === "thinking" && end.durationMs === undefined ? end.id : undefined;
    });
    const where = (): Where => ({
        session, state: state(), agents: h()!.view.agents, hideLive: live(), lastTurn: h()!.view.turns.at(-1)?.blocks,
        writing: writing(), paced: (id) => paced(id, live()), thought: thought(),
    });
    const log = createMemo(() => workLog(segs()), undefined, { equals: sameLog });
    const opened = () => !foldable() || isOpen(session, key, prefs.expandActivity);
    // The live line and the reply can change on every chunk. Neither changes the summaries of finished tools.
    const runs = createMemo(() => {
        if (!log().inside.length || !opened()) return;
        try {
            const w = where(), depth = foldable() ? 1 : 0;
            return { rows: segs().map((s) => s.kind === "work" ? runRows(w, s.items, depth) : undefined) };
        } catch (error) {
            // Let the view keep its last complete turn. Old rows no longer belong to the same indices.
            return { error };
        }
    });

    return () => {
        const t = turn();
        if (!h() || !t) return { gone: true };
        const w = where();
        const all = segs(), layout = log(), groups = runs();
        if (groups && "error" in groups) throw groups.error;
        const over = foldable(), open = opened();
        if (t.folded && open && over) queueMicrotask(() => void loadTurn(h(), t.id));
        const rows: Row[] = [];
        const put = (i: number, d: number) => {
            const s = all[i]!;
            if (s.kind === "work") rows.push(...(groups?.rows[i] ?? []));
            else rows.push(...itemRows(w, s.item, d));
        };
        for (let i = 0; i < layout.lead; i++) put(i, 0);
        if (over && layout.inside.length) {
            rows.push({ k: "worked", id: key, label: workedLabel(t.startedAt, t.endedAt) ?? "Work log", open: open || undefined, here: here(session, key) });
            if (open) for (const i of layout.inside) put(i, 1);
            for (const i of layout.outside) put(i, 0);
        } else for (const i of layout.all) put(i, 0);
        const c = changes();
        const card = c && changesCard(c, t, state().cwd, state().branch);
        if (card) rows.push(card);
        if (over && t.prompt) {
            if (END_TEXT[t.status] && !(t.status === "error" && hasErrorCard(t.blocks))) rows.push({ k: "end", id: `${t.id}:end`, text: t.status === "aborted" ? stoppedText(t, state()) : END_TEXT[t.status], how: t.status });
            const said = t.blocks.some((b) => b.t === "text" && b.text.trim());
            const forks = !t.archived && !asides.has(session) && forkAnchor(h()!.view.turns, at()) !== undefined;
            if (said || (!onlyLimit(t.blocks) && (forks || t.endedAt))) rows.push({ k: "foot", id: `${t.id}:foot`, copy: said || undefined, fork: forks || undefined, time: t.endedAt && promptTime(t.endedAt) });
        }
        const l = line();
        if (live() && l && !(l.kind === "tool" && saidLive(rows, l.toolId))) {
            const step = stepOf(l.steps);
            rows.push({ k: "live", id: `${t.id}:live`, key: l.key, kind: l.kind, label: step ?? l.label, detail: step ? undefined : l.detail, mono: l.mono || undefined, meta: l.meta, since: l.since, step: liveStep(l, t.blocks, w.thought) });
        }
        return { id: t.id, prompt: promptOf(session, t), rows, live: live() || undefined, archived: t.archived || undefined, imported: t.imported || undefined };
    };
});
export type { Block, ToolBlock };
