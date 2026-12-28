// A file in Changes. The list can hold all its lines, or just its name and counts.
// Drawn cards ask for missing hunks. Opening a gap asks once for the whole file.
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type { GitScope } from "@shared/protocol";
import { expand, gaps, matchesListing, sameDiff, type Expanded } from "../lib/diff-expand";
import type { ReviewFile } from "../lib/review-menu";
import type { SessionHandle } from "./app";
import { toast } from "./app";
import { fetchGitChanges, sessionReadReady, useGitChanges } from "./changes";
import { prefs } from "./prefs";

/** A file read uses the exact same arguments as its list. A turn or base
 * remembered from a different scope doesn't travel with it. */
export function useFileChanges(handle: () => SessionHandle, scope: () => GitScope, base: () => string | undefined, turn: () => number | undefined, worktree: () => string | undefined, commit: () => string | undefined) {
    const from = () => scope() === "branch" ? base() : undefined;
    const which = () => scope() === "turn" ? turn() : undefined;
    const sha = () => scope() === "commit" ? commit() : undefined;
    const [git] = useGitChanges(handle, scope, from, which, worktree, sha, { first: true });
    const source = createMemo(() => ({
        id: handle().id, scope: scope(), base: from(), turn: which(), worktree: worktree(), commit: sha(), whitespace: prefs.reviewIgnoreWhitespace,
    }));
    const ready = () => !git.loading && sessionReadReady(handle());
    return { git, source, ready };
}

type Listing = ReturnType<typeof useFileChanges>;
type Source = ReturnType<Listing["source"]>;
const key = (f: ReviewFile) => f.pathToken ?? f.path;

async function read(q: Source, file: ReviewFile, full: boolean) {
    const r = await fetchGitChanges(q.id, q.scope, q.base, file.path, q.turn, q.worktree, file.pathToken, { commit: q.commit, full });
    const got = r.files.find((f) => key(f) === key(file));
    if (!r.error && got && !got.deferred) return { file: got };
    return { error: r.error ?? (r.files.length ? "Couldn't load this diff." : "No longer changed. Refresh.") };
}

export function createFileDiff(list: () => Listing | undefined, file: () => ReviewFile | undefined, visible: () => boolean) {
    const item = createMemo(() => ({ file: file(), source: list()?.source() }));
    type Item = ReturnType<typeof item>;
    let closed = false;
    onCleanup(() => { closed = true; });
    const current = (at: Item) => !closed && item() === at;
    const [result, setResult] = createSignal<{ at: Item; file?: ReviewFile; error?: string }>();
    let reading: Item | undefined;
    async function retry() {
        const at = item();
        if (!at.source || !at.file?.deferred || !list()?.ready() || reading === at || closed) return;
        reading = at;
        if (result()?.error) setResult(undefined);
        const reply = await read(at.source, at.file, false);
        if (reading === at) reading = undefined;
        if (current(at)) setResult({ at, ...reply });
    }
    // Keep a comment being written in place during a refresh of this file.
    // A different folder, comparison or file must never inherit those lines.
    createEffect(on([item, visible, () => list()?.ready()], ([at, show, ready]) => {
        const old = result()?.at;
        if (old && (!at.file?.deferred || at.source !== old.source || key(at.file) !== key(old.file!))) setResult(undefined);
        if (show && ready && at !== old) void retry();
    }));
    const error = () => result()?.at === item() ? result()?.error : undefined;
    const shown = createMemo(() => {
        const { file: f, source } = item();
        const last = result();
        return f?.deferred && last?.file && last.at.source === source && key(f) === key(last.file) ? last.file : f;
    });
    const ready = () => list()?.ready() && (!file()?.deferred || result()?.at === item());
    const [waiting, setWaiting] = createSignal<Item>();
    const fetching = () => waiting() === item();
    // Repainting a card or receiving the same hunks again keeps its open gaps.
    // Matching hunk numbers alone don't identify a file or its contents.
    const content = createMemo(() => ({ file: shown(), source: list()?.source() }), undefined, {
        equals: (a, b) => !!a && a.source === b.source && !!a.file && !!b.file && key(a.file) === key(b.file) && sameDiff(a.file, b.file),
    });
    type Opened = { of: ReturnType<typeof content>; all: ReviewFile; open: Set<number>; expanded: Expanded };
    const [seen, setSeen] = createSignal<Opened>();
    createEffect(on(content, () => setSeen(undefined), { defer: true }));
    const opened = () => seen()?.of === content() ? seen() : undefined;
    const expanded = createMemo(() => {
        const f = shown();
        return opened()?.expanded ?? expand(f ?? { hunks: [] }, undefined, new Set());
    });
    const drawn = createMemo(() => opened() ? { ...shown()!, hunks: expanded().hunks } : shown());
    async function openGap(at: number) {
        const f = shown(), was = item();
        if (!was.source || !f || f.deferred || !ready() || fetching() || closed) return;
        const gap = gaps(f).find((g) => g.at === at);
        const before = opened();
        if (!gap || before?.open.has(at)) return;
        let all = before?.all;
        if (!all) {
            setWaiting(was);
            const reply = await read(was.source, f, true);
            if (waiting() === was) setWaiting(undefined);
            if (!current(was) || !ready()) return;
            if (!reply.file) return void toast(reply.error, "warn");
            if (!matchesListing(f, reply.file)) return void toast("The file changed. Refresh to see it.", "warn");
            all = reply.file;
        }
        const open = new Set(before?.open).add(at);
        const next = expand(f, all, open);
        if (next.stale.length) {
            const end = gap.newFrom + gap.count - 1;
            const cut = all.truncated && !all.hunks.some((h) => h.lines.some((l) => (l.b ?? 0) >= end));
            return void toast(cut ? "Too long to show here." : "The file changed. Refresh to see it.", "warn");
        }
        setSeen({ of: content(), all, open, expanded: next });
    }
    return { shown, error, ready, retry, drawn, expanded, fetching, openGap, content };
}
