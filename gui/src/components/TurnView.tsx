import { RenderBoundary } from "./ui/ErrorBoundary";
import { editInFolder } from "../lib/edit-folder";
import { createComputed, createEffect, createMemo, createResource, createSignal, For, Index, Match, on, onCleanup, Show, Switch, untrack } from "solid-js";
import { AlertTriangle, ArrowUpRight, ChevronRight, Clock, CornerDownRight, Folder, FolderGit2, GitFork, MessageSquareText, RotateCcw, Square, ExternalLink, SquareTerminal } from "lucide-solid";
import { tip } from "../lib/tip";
import type { AgentRun, Block, CompactBlock, FileDiff as Diff, ImportedBlock, NoticeBlock, PeerBlock, SessionState, ShellBlock, TextBlock, ThinkingBlock, Turn, TurnPlace } from "@shared/protocol";
import { basename, firstChangedLine, plural, promptTime, shortPrompt, stripAnsi, tildify } from "@words/format";
import { cardShape, incompleteLine, placeName, PLACES_SHOWN, placeSub, placeRows, placesTotal, sharedLine, WHO_NAMED, workers, type OwnPlace } from "../lib/turn-places";
import { agentProvider } from "../lib/agent-marks";
import { liveLine, workedLabel, workSegments } from "../lib/live-line";
import { formatSize } from "../lib/attachments";
import { linesLabel, linesPhrase, splitComments } from "@words/review-comments";
import { prefs } from "../state/prefs";
import { changedOutside, fetchGitChanges, gitRefreshGen, lastEnded, sessionReadReady, type GitView } from "../state/changes";
import { openInEditor, openReview, openWorktreeReview } from "../state/actions";
import { findReveal, setViewedImage } from "../state/ui";
import { imagesReady, promptImages, wholePromptImages, type PromptImage } from "../state/images";
import { ActivityGroup, groupBlocks, Stat, Thinking, WorkRun, type Item } from "./blocks/Activity";
import { Markdown } from "./blocks/Markdown";
import { CopyButton, Spinner } from "./ui/bits";
import { ProviderIcon } from "./ui/ProviderIcon";
import { activate } from "../state/navigation";
import { app, awayMachine, editorReaches, openFileLabel, restoredFrom } from "../state/app";
import { handleFor, handleVersion, loadTurn } from "../state/handles";
import { toast } from "../state/toasts";
import { machine, os } from "../lib/platform";
import { Notice } from "./blocks/Notices";
import { tagsFor } from "../lib/tags-slot";
import { commandLead } from "@words/commands";
import { hasCompactSummary, hasErrorCard, isWorkRow, leadingNotices, onlyLimit, quietBlocks, quietWake, shownBlocks } from "@words/notices";
import { LiveLine, motionMs } from "./LiveLine";

/** A work log opened by a click: segments drawn at once, then in each frame after. */
const WORK_FIRST = 24;
const WORK_MORE = 8;

/** A prompt's images as thumbnails; the count alone when they can't be had (asked again after a reconnect). */
function PromptImages(p: { sessionId?: string; turn: Turn; count: number }) {
    const key = () => p.turn.prompt?.imagesKey;
    const [fetched] = createResource(
        () => {
            const k = key();
            return p.sessionId && p.turn.pos && k && imagesReady(p.sessionId) ? { id: p.sessionId, pos: p.turn.pos, key: k } : undefined;
        },
        (k) => promptImages(k.id, k.pos, k.key).then((images) => ({ key: k.key, images }), () => ({ key: k.key, images: [] as PromptImage[] })),
    );
    // Only the images the prompt has now: the last ones fetched stay while offline, never another prompt's.
    const images = () => {
        const f = fetched();
        const k = key();
        return f && k && f.key === k ? f.images : undefined;
    };
    const label = () => `${p.count} image${p.count === 1 ? "" : "s"}`;
    // Each image's place, kept from the first frame while it's fetched: what's below doesn't move when it comes.
    const sizes = () => {
        const s = p.turn.prompt?.imageSizes;
        return s?.length === p.count ? s : undefined;
    };
    const failed = () => fetched()?.key === key() && !fetched()?.images.length;
    // Whole only for the viewer (state/images.ts holds thumbnails): asked for, then shown, as a call's images are.
    const view = (index: number, from: Element) => {
        const k = key();
        const thumbs = images();
        if (!p.sessionId || !p.turn.pos || !k || !thumbs) return;
        wholePromptImages(p.sessionId, p.turn.pos, k).then(
            (whole) => whole.length && setViewedImage({ images: whole.map((m, n) => ({ name: `Image ${n + 1}`, full: m, preview: thumbs[n]?.thumb })), index, from }),
            () => toast("Couldn't open the image", "error"),
        );
    };
    const width = (k: number) => {
        const [w, h] = sizes()?.[k] ?? [0, 0];
        return `calc(${w && h ? Math.min(220, Math.max(56, (96 * w) / h)) : 128} * var(--sp))`;
    };
    const chip = () => (
        <Show when={sizes() && !failed()} fallback={<span class="msg-file">{label()}</span>}>
            <For each={sizes()}>{(_, i) => <span class="prompt-image wait" style={{ width: width(i()) }} role="img" aria-label={`Image ${i() + 1} of ${p.count}`} />}</For>
        </Show>
    );
    return (
        <Show when={images()?.length} fallback={chip()}>
            <For each={images()}>
                {(img, i) => (
                    <button
                        class={`prompt-image ${sizes() ? "sized" : ""}`}
                        style={sizes() ? { width: width(i()) } : undefined}
                        title="View full size"
                        aria-label={`View image ${i() + 1} of ${images()!.length}`}
                        onClick={(e) => view(i(), e.currentTarget)}
                    >
                        <img src={img.thumb} alt="" />
                    </button>
                )}
            </For>
        </Show>
    );
}

/**
 * A message from the agent in another session, started a turn or joined one: quoted in the reply's column, not the
 * user's bubble. Which session is on hover (and read out); a click opens it. A long one opens and closes.
 */
function PeerQuote(p: { from: { id: string; title: string }; /** The session it came to. */ in?: string; text: string; find?: string; reveal?: boolean }) {
    const [open, setOpen] = createSignal(false);
    // Lines that show: Markdown's blank lines between paragraphs don't make a message long.
    const long = () => p.text.split("\n").filter((l) => l.trim()).length > 10 || p.text.length > 900;
    createEffect(() => p.reveal && setOpen(true));
    // One on another machine than the session it came to is named `<machine>/<id>`; one on the same, by its id alone.
    const at = () => /^([^/]+)\/(.+)$/.exec(p.from.id);
    const from = () => `“${p.from.title}”${at() ? ` on ${at()![1]}` : ""}`;
    const show = () => {
        const m = at();
        // The machine this session is on, as this window names it: a server's name, "" this computer, none the window's own.
        const here = p.in === undefined ? undefined : awayMachine(p.in);
        // To a session on a server, this computer goes by a name of its own (far-peers.ts HOME_NAME).
        const home = os === "macos" ? "mac" : "desktop";
        const on = !m ? here : m[1] === home && (here ?? machine) ? "" : m[1]!;
        if (on !== undefined) restoredFrom(m ? m[2]! : p.from.id, on);
        void activate(m ? m[2]! : p.from.id);
    };
    return (
        <div class="peer-card">
            <button class="peer-head" title={`Open ${from()}`} aria-label={`Message from ${from()}`} onClick={show}>
                <MessageSquareText size={14} aria-hidden="true" />
                <span class="truncate">{p.from.title}{at() ? ` · ${at()![1]}` : ""}</span>
                <ArrowUpRight size={14} aria-hidden="true" />
            </button>
            <div class={`peer-body ${long() && !open() ? "clamped" : ""}`} data-find={p.find}>
                <Markdown text={p.text} />
            </div>
            <Show when={long()}>
                <button class="link-btn more" aria-expanded={open()} onClick={() => setOpen(!open())}>
                    {open() ? "Show less" : "Show more"}
                </button>
            </Show>
        </div>
    );
}

export function UserPrompt(p: { turn: Turn; sessionId?: string; onRewind?: (index: number) => void }) {
    const [expanded, setExpanded] = createSignal(false);
    const raw = () => p.turn.prompt?.text ?? "";
    const canRewind = () => p.turn.prompt?.index != null && Boolean(p.onRewind) && !p.turn.archived;
    /** What was typed, and the review comments sent with it (drawn as cards, not markup). */
    const parts = createMemo(() => splitComments(raw()));
    const text = () => parts().text;
    const long = () => text().split("\n").length > 14 || text().length > 1400;
    const shell = () => text().startsWith("!");
    /** A command's "/name", drawn as the composer draws it. */
    const lead = () => (p.turn.prompt?.command ? commandLead(text()) : "");
    const words = () => text().slice(lead().length);
    createEffect(on(findReveal, (r) => r?.turnId === p.turn.id && r.part === "prompt" && long() && setExpanded(true)));
    // A long prompt or message opens and closes.
    const clamped = () => (long() && !expanded() ? "clamped" : "");
    const more = () => (
        <Show when={long()}>
            <button class="link-btn bubble-more" data-find-skip aria-expanded={expanded()} onClick={() => setExpanded(!expanded())}>
                {expanded() ? "Show less" : "Show more"}
            </button>
        </Show>
    );
    // A message from the agent in another session that started this turn.
    const from = p.turn.prompt?.from;
    if (from) return <PeerQuote from={from} in={p.sessionId} text={text()} find="prompt" reveal={expanded()} />;
    // Started by a wake event (PR watch, monitor, background work), not by the user: folded into the work log.
    if (p.turn.prompt?.wake) return null;
    // At the right, as wide as its text: attachments above it, and under it, always there, Copy and Rewind.
    return (
        <div class={`msg-user ${p.turn.prompt?.steered ? "steered" : ""}`}>
            {/* A steer can appear before the CLI confirms delivery. */}
            <Show when={p.turn.prompt?.steered}>
                <span class="msg-tag" data-find-skip title="Sent during a reply">
                    <CornerDownRight size={12} aria-hidden="true" />
                    Steering message
                </span>
            </Show>
            <Show when={p.turn.prompt?.scheduled}>
                {(label) => (
                    <span class="msg-tag" data-find-skip>
                        <Clock size={12} /> {label()}
                    </span>
                )}
            </Show>
            <Show when={p.turn.prompt?.images}>
                {(n) => (
                    <div class="msg-images" data-find-skip>
                        <PromptImages sessionId={p.sessionId} turn={p.turn} count={n()} />
                    </div>
                )}
            </Show>
            <Show when={p.turn.prompt?.files?.length}>
                <div class="msg-files" data-find-skip>
                    <For each={p.turn.prompt?.files ?? []}>
                        {(f) => (
                            <span class="msg-file" title={`${f.name} · ${formatSize(f.size)}${f.lines !== undefined ? ` · ${plural(f.lines, "line")}` : ""}`}>
                                <span class="mono truncate">{f.name}</span>
                                <span class="dim">{f.from === "side-chat" && f.lines !== undefined ? plural(f.lines, "line") : formatSize(f.size)}</span>
                            </span>
                        )}
                    </For>
                </div>
            </Show>
            {/* Not for a message that's only attachments (a side chat's answer brought back, say). */}
            <Show when={text().trim()}>
                <div class={`bubble user-bubble ${shell() ? "shell" : ""} ${clamped()} ${shortPrompt(text()) && !parts().comments.length ? "short" : ""}`} data-find="prompt">
                    <Show when={shell()} fallback={<span class="user-text"><Show when={lead()}><span class="hl-cmd">{lead()}</span></Show>{tagsFor(words())?.sentText(words(), p.turn.blocks.flatMap((b) => (b.t === "notice" ? [b.text] : []))) ?? words()}</span>}>
                        <span class="user-text mono">
                            <SquareTerminal size={13} /> {text().slice(1)}
                        </span>
                    </Show>
                    {more()}
                </div>
            </Show>
            <Show when={parts().comments.length}>
                <div class="msg-comments" data-find="prompt">
                    <For each={parts().comments}>
                        {(c) => (
                            <button class="msg-comment" title={`Show ${c.path} in the review`} aria-label={`Comment on ${c.path}, ${linesPhrase(c)}: ${c.text}. Show the file in the review`} onClick={() => openReview(c.path)}>
                                <span class="mono msg-comment-loc" data-find-skip>{c.path.split("/").pop()}:{linesLabel(c)}</span>
                                <span class="msg-comment-text">{c.text}</span>
                            </button>
                        )}
                    </For>
                </div>
            </Show>
            <Show when={raw().trim() || canRewind()}>
            <div class="msg-actions" data-find-skip>
                <Show when={raw().trim()}>
                    <CopyButton text={raw} label="Copy prompt" />
                </Show>
                <Show when={canRewind()}>
                    <button class="icon-btn" {...tip("Rewind to before this prompt")} aria-label="Rewind to before this prompt" onClick={() => p.onRewind!(p.turn.prompt!.index!)}>
                        <RotateCcw size={14} />
                    </button>
                </Show>
            </div>
            </Show>
        </div>
    );
}

/** Something the model said on its way (more work followed): one quoted line. */
export function Narration(p: { block: TextBlock }) {
    const [open, setOpen] = createSignal(false);
    const line = () => p.block.text.replace(/```[\s\S]*?```/g, " ").replace(/[*_`>#]/g, "").replace(/\s+/g, " ").trim();
    createEffect(on(findReveal, (r) => r?.part === p.block.id && setOpen(true)));
    return (
        <div class="say" data-open={open() || undefined} data-find={p.block.id}>
            <Show
                when={open()}
                fallback={
                    <button class="say-line" onClick={() => setOpen(true)} aria-expanded={false}>
                        <span class="say-text" data-find-skip>
                            “{line()}”
                        </span>
                        <ChevronRight size={13} class="chev" />
                    </button>
                }
            >
                <div class="say-full narration">
                    <Markdown text={p.block.text} />
                    <button class="link-btn" onClick={() => setOpen(false)} aria-expanded={true}>
                        Show less
                    </button>
                </div>
            </Show>
        </div>
    );
}


/** Heads a conversation brought in from Claude Code or Codex: shown, but it can't be rewound or edited. */
function Imported(p: { block: ImportedBlock }) {
    const date = () => (p.block.startedAt ? new Date(p.block.startedAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : undefined);
    return (
        <div class="rule compacted imported">
            <div class="rule-line">
                <span class="stopped-line" />
                <span class="rule-label">
                    Imported from {p.block.source}
                    <Show when={date()}> · {date()}</Show>
                    <Show when={p.block.omitted}> · {plural(p.block.omitted, "earlier message")} not imported</Show>
                </span>
                <span class="stopped-line" />
            </div>
        </div>
    );
}

function Compacted(p: { block: CompactBlock; leaving?: boolean }) {
    const [open, setOpen] = createSignal(false);
    const hasSummary = () => hasCompactSummary(p.block.summary);
    createEffect(on(findReveal, (r) => r?.part === p.block.id && hasSummary() && setOpen(true)));
    return (
        <div class={`rule compacted ${p.leaving ? "leaving" : ""}`} data-open={open() || undefined} data-find={p.block.id}>
            <div class="rule-line" data-find-skip>
                <span class="stopped-line" />
                <span class="rule-label">
                    {p.block.idle ? "Compacted while idle" : "Conversation compacted"}
                    <Show when={hasSummary()}>
                        {" · "}
                        <button class="link-btn" aria-expanded={open()} onClick={() => setOpen(!open())}>
                            {open() ? "hide summary" : "view summary"}
                        </button>
                    </Show>
                </span>
                <span class="stopped-line" />
            </div>
            <Show when={open()}>
                <div class="rule-detail compacted-summary">
                    <Markdown text={p.block.summary} class="small" />
                </div>
            </Show>
        </div>
    );
}

/** A command you ran yourself ("!cmd"): a command card, marked as yours. */
function Shell(p: { block: ShellBlock }) {
    return (
        <div class={`youran shell-block ${findReveal()?.part === p.block.id ? "found" : ""}`} data-find={p.block.id}>
            <div class="youran-head">
                <span class="youran-label" data-find-skip>You ran</span>
                <code class="youran-cmd" title={p.block.command}>{p.block.command}</code>
                <Show
                    when={p.block.running}
                    fallback={
                        <span class="pill" data-tone={p.block.exitCode ? "red" : undefined} data-find-skip>
                            Exit {p.block.exitCode ?? "?"}
                        </span>
                    }
                >
                    <span class="pill" data-find-skip>
                        <Spinner size={11} /> Running
                    </span>
                </Show>
            </div>
            <Show when={p.block.output}>
                <pre class="term-out youran-out" tabIndex={0}>{stripAnsi(p.block.output)}</pre>
            </Show>
        </div>
    );
}

/** `pathToken`: the name hides a registered value (GitFileDiff.pathToken): reviewed and opened by it. */
type Changed = { path: string; status: Diff["status"]; added: number; removed: number; line?: number; pathToken?: string; since?: "changed" | "gone"; /** Moved: its old name. */ from?: string; change?: string };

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

/** The path relative to the project, split for the eye: a faint folder, a clear name. */
export function SplitPath(p: { path: string; cwd?: string }) {
    const rel = () => (p.cwd && p.path.startsWith(p.cwd + "/") ? p.path.slice(p.cwd.length + 1) : p.path);
    const cut = () => rel().lastIndexOf("/");
    return (
        <span class="path" title={p.path}>
            <Show when={cut() >= 0}>
                <span class="path-dir">{rel().slice(0, cut() + 1)}</span>
            </Show>
            <span class="path-base">{cut() >= 0 ? rel().slice(cut() + 1) : rel()}</span>
        </span>
    );
}

export const FILES_SHOWN = 6;

const recordedTurns = new Map<string, GitView>();
const RECORDED_KEPT = 400;

/** `branch`: the session's own folder's, for its row when the turn worked in other places too. */
type ChangesProps = { turn: Turn; cwd: string; branch?: string; sessionId: string; busy: boolean; agents?: AgentRun[]; provider?: string };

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

function ChangesCard(p: ChangesProps) {
    const [ok, editsOnly, snapshotDiff, files, total, places, own, shape, rows, who, incomplete, shared, cut] = changesOf(p);
    const setAside = () => ok()?.setAside;
    const one = () => places()[0]!;
    /** The one place's files that aren't listed. */
    const unlisted = () => (one().files ?? 0) - (one().top?.length ?? 0);
    const openFile = (f: Changed & { at?: number }) => void openInEditor(f.path, f.line ?? f.at, { sessionId: p.sessionId, gitToken: f.pathToken });
    // Of a turn cut off before its end there's no view: what's uncommitted is what there is to see.
    const reviewChanges = (path?: string, token?: string) => openReview(path, snapshotDiff() ? "turn" : "uncommitted", snapshotDiff() ? p.turn.snapshotId : undefined, token);
    // What the turn did in another worktree it was already there for; one it made, its branch.
    const reviewPlace = (place: TurnPlace, path?: string, token?: string) => openWorktreeReview(place.path, path, token, place.from ? p.turn.snapshotId : undefined);
    const [all, setAll] = createSignal(false);
    const [allPlaces, setAllPlaces] = createSignal(false);
    return (
        <Show when={own() || places().length || cut() || setAside()}>
            <div class="chg" data-find-skip>
                <Switch>
                    {/* Its own folder: the files, as before. */}
                    <Match when={shape() === "files" && (own() || cut())}>
                        <header class="chg-head">
                            <span class="chg-title">{own() ? plural(own()!.files, "changed file") : "Changes not recorded"}</span>
                            <Show when={files().length}>
                                <Stat {...total()} />
                            </Show>
                            <span class="grow" />
                            {/* Keep recorded changes tied to this turn, even after later edits. */}
                            <Show when={!editsOnly()}>
                                <button class="btn btn-sm" onClick={() => reviewChanges()}>
                                    Review changes
                                </button>
                            </Show>
                        </header>
                        <ul class="chg-files">
                            <For each={all() ? files() : files().slice(0, FILES_SHOWN)}>
                                {(f) => (
                                    <li class="chg-file">
                                        <button class="chg-file-main" onClick={() => (editsOnly() ? openFile(f) : reviewChanges(f.path, f.pathToken))}>
                                            <SplitPath path={f.path} cwd={p.cwd} />
                                            <Show when={f.status === "added"}>
                                                <span class="tag">new</span>
                                            </Show>
                                            <Show when={f.status === "deleted"}>
                                                <span class="tag">deleted</span>
                                            </Show>
                                            <Show when={f.change === "renamed" && f.from}>
                                                <span class="tag" title={`Renamed from ${f.from}`}>renamed</span>
                                            </Show>
                                            {/* Committed on a branch the folder then left: not there as the turn left it. */}
                                            <Show when={f.since}>{(since) => <span class="tag">{since() === "gone" ? "not in folder" : "changed since"}</span>}</Show>
                                        </button>
                                        <Stat {...f} />
                                        {/* A name kept from the screen can only be handed to an editor (gitToken). */}
                                        <Show when={f.status !== "deleted" && (!f.pathToken || editorReaches(p.sessionId))}>
                                            <button class="icon-btn icon-btn-sm open-editor" title={openFileLabel(p.sessionId)} aria-label={`Open ${f.path}`} onClick={() => openFile(f)}>
                                                <ExternalLink size={13} />
                                            </button>
                                        </Show>
                                    </li>
                                )}
                            </For>
                        </ul>
                        <Show when={files().length > FILES_SHOWN && !all()}>
                            <button class="chg-more" onClick={() => setAll(true)}>
                                {plural(files().length - FILES_SHOWN, "more file")}
                            </button>
                        </Show>
                    </Match>
                    {/* Nothing of its own to list, and why is said below. */}
                    <Match when={setAside() && shape() === "files"}>
                        <header class="chg-head">
                            <span class="chg-title">No changed files</span>
                        </header>
                    </Match>
                    {/* One other worktree: its files, with its branch beside Review. */}
                    <Match when={shape() === "worktree"}>
                        <header class="chg-head">
                            {/* Not this session's folder: said where, as the header shows this one's branch. */}
                            <span class="chg-title">{`${one().files !== undefined ? plural(one().files!, "changed file") : "Changes"} in ${one().main ? "the main checkout" : "another worktree"}`}</span>
                            <Show when={one().files !== undefined}>
                                <Stat {...one()} />
                            </Show>
                            <Show when={one().commits}>
                                <span class="chg-sub">· {plural(one().commits!, "commit")}</span>
                            </Show>
                            <span class="grow" />
                            <span class="chg-branch" title={`Worktree ${tildify(one().path, app.hello?.homeDir)}${one().base ? `, against ${one().base}` : ""}`}>
                                <FolderGit2 size={12} />
                                <span class="truncate mono">{one().branch ?? basename(one().path)}</span>
                            </span>
                            <Show when={reviewable(one())}>
                                <button class="btn btn-sm" onClick={() => reviewPlace(one())}>
                                    Review changes
                                </button>
                            </Show>
                        </header>
                        <Show when={one().top?.length}>
                            <ul class="chg-files">
                                <For each={one().top}>
                                    {(f) => (
                                        <li class="chg-file">
                                            <button class="chg-file-main" onClick={() => reviewPlace(one(), f.path, f.pathToken)}>
                                                <SplitPath path={f.path} />
                                                <Show when={f.change === "added"}>
                                                    <span class="tag">new</span>
                                                </Show>
                                            </button>
                                            <Stat {...f} />
                                        </li>
                                    )}
                                </For>
                            </ul>
                            <Show when={unlisted() > 0}>
                                <button class="chg-more" onClick={() => reviewPlace(one())}>
                                    {plural(unlisted(), "more file")}
                                </button>
                            </Show>
                        </Show>
                    </Match>
                    {/* Several places: a row each, its own folder first, then the busiest, with who worked there. */}
                    <Match when={shape() === "places"}>
                        <header class="chg-head">
                            <span class="chg-title">Changes in {rows().length} places</span>
                            <span class="chg-sub">{plural(placesTotal(rows()).files, "file")}</span>
                            <Stat {...placesTotal(rows())} />
                            <span class="grow" />
                        </header>
                        <div class="chg-files">
                            <For each={allPlaces() ? rows() : rows().slice(0, PLACES_SHOWN)}>
                                {(r) => {
                                    const folk = () => (r.own ? [] : who().get(r.place.path) ?? []);
                                    return (
                                        <div class="place-row">
                                            <span class="place-ic">{r.own ? <Folder size={15} /> : <FolderGit2 size={15} />}</span>
                                            <span class="place-name">
                                                <span class="truncate place-title" title={tildify(r.own ? p.cwd : r.place.path, app.hello?.homeDir)}>
                                                    {r.own ? "This folder" : placeName(r.place as TurnPlace)}
                                                </span>
                                                <Show when={r.own ? p.branch : placeSub(r.place as TurnPlace)}>
                                                    {(b) => <span class="truncate place-branch">{b()}</span>}
                                                </Show>
                                            </span>
                                            <span class="place-who">
                                                <For each={folk().slice(0, WHO_NAMED)}>
                                                    {(w) => (
                                                        <span class="place-ag" title={w.you ? "This session" : w.label}>
                                                            <Show when={w.provider}>
                                                                <ProviderIcon id={w.provider!} size={12} />
                                                            </Show>
                                                            <span class="truncate">{w.label}</span>
                                                        </span>
                                                    )}
                                                </For>
                                                <Show when={folk().length > WHO_NAMED}>
                                                    <span class="place-ag more" title={folk().slice(WHO_NAMED).map((w) => w.label).join(", ")}>+{folk().length - WHO_NAMED}</span>
                                                </Show>
                                            </span>
                                            <span class="place-files">{r.place.files !== undefined ? plural(r.place.files, "file") : ""}</span>
                                            <Show when={r.place.files !== undefined} fallback={<span class="stat" />}>
                                                <Stat {...r.place} />
                                            </Show>
                                            {/* Edits only where Git doesn't look: no view of them to review. */}
                                            <Show when={r.own ? !editsOnly() : reviewable(r.place as TurnPlace)} fallback={<span />}>
                                                <button class="btn btn-sm" onClick={() => (r.own ? reviewChanges() : reviewPlace(r.place as TurnPlace))}>
                                                    Review
                                                </button>
                                            </Show>
                                        </div>
                                    );
                                }}
                            </For>
                            <Show when={rows().length > PLACES_SHOWN}>
                                <button class="chg-more" onClick={() => setAllPlaces(!allPlaces())}>
                                    {allPlaces() ? "Show fewer" : plural(rows().length - PLACES_SHOWN, "more place")}
                                </button>
                            </Show>
                        </div>
                    </Match>
                </Switch>
                {setAside() && <p class="chg-note muted">{setAside()}</p>}
                <Show when={shared()}>
                    {(line) => (
                        <p class="chg-note">
                            <AlertTriangle size={12} />
                            {line()}
                        </p>
                    )}
                </Show>
                {/* What the snapshot left out, in a line; why, in its tooltip. */}
                <Show when={incomplete()}>
                    {(line) => (
                        <p class="chg-note" title={line().detail}>
                            <AlertTriangle size={12} />
                            {line().text}
                        </p>
                    )}
                </Show>
            </div>
        </Show>
    );
}

export const END_TEXT: Partial<Record<Turn["status"], string>> = {
    aborted: "Stopped",
    error: "Stopped with an error",
    denied: "Stopped after a declined tool call",
    max_turns: "Stopped at the turn limit",
    blocked: "Blocked by a hook",
};

/**
 * How a command's row ends when its turn ended and it didn't: what the row says first (src/backends/codex-live.ts,
 * which leaves one running). It stays in the conversation, so it tells later that the turn's command outlived it.
 */
const LEFT_RUNNING = "Still running in the background";

/**
 * How a stopped turn's line reads. A command it started can outlast it (Codex leaves one running; any CLI's
 * background command does): then the line says so.
 */
export function stoppedText(turn: Turn, state: SessionState): string {
    const calls = new Set(turn.blocks.flatMap((b) => (b.t === "tool" ? [b.id] : [])));
    const left = (state.backgroundTasks ?? []).filter((t) => t.kind === "shell" && t.toolUseId !== undefined && calls.has(t.toolUseId));
    if (left.some((t) => t.status === "running")) return "Stopped. A command it started is still running.";
    // It ran on past the stop, however it ended since (by itself, by the user's Stop, with Cavvy). The list of what
    // ran is only kept a while: the command's own row says so for good (LEFT_RUNNING).
    const after = left.some((t) => turn.endedAt !== undefined && (t.endedAt ?? 0) > turn.endedAt);
    if (after || turn.blocks.some((b) => b.t === "tool" && b.output?.startsWith(LEFT_RUNNING))) return "Stopped. A command it started ran on after that.";
    return END_TEXT.aborted!;
}

type TurnViewProps = {
    turn: Turn;
    state: SessionState;
    last: boolean;
    agents?: AgentRun[];
    onRewind?: (index: number) => void;
    onFork?: () => void;
    workOpen?: boolean;
    /** The reader is reading away from the end (not just pushed there by a row they opened): as it ends, its work stays open. */
    keepWorkOpen?: () => boolean;
    onWorkOpen?: (open: boolean) => void;
    onToggleWork?: (el: HTMLElement, toggle: () => void) => void;
    /** Ended by a steer whose turn (or one after it) still runs: its work stays open until that chain ends. */
    held?: boolean;
    /** A turn such a steer ended shows a call still under way as a row (Transcript): the live line doesn't name it again. */
    rowsLive?: () => boolean;
    /** The turn's element, once (Transcript tracks how far it is from the view, and finds it by id). */
    onElement?: (el: HTMLElement, turnId: string) => void;
    /** The work, faded out, folds away now (`fold`): Transcript keeps what's in sight from jumping as it does. */
    onFold?: (el: HTMLElement, fold: () => void) => void;
    /** Far from the view a while: only its box is kept, at the size it was drawn at (Transcript), nothing in it. */
    gone?: () => boolean;
};

/** Finished turns whose work stayed open as they ended, drawn where it was rather than in the work log's box (by session and turn). */
const keptFlat = new Set<string>();
const KEPT_FLAT = 400;

export function TurnView(p: TurnViewProps) {
    return <RenderBoundary raw={() => p.turn}><TurnViewContent {...p} /></RenderBoundary>;
}

function TurnViewContent(p: TurnViewProps) {
    let article: HTMLElement | undefined;
    // A limit's card takes the place of the turn's earlier "limit reached" (lib/notices.ts).
    const running = () => p.turn.status === "running";
    // A turn a wake started (a watched pull request, a monitor, background work ending), not the user or another
    // session: no prompt row says so. What woke it is a quiet line, the first of the turn's work (folding away with
    // it), or over the reply alone when there's no work.
    const quiet = untrack(() => quietWake(p.turn.prompt));
    const wokenBy: NoticeBlock | undefined = quiet ? { t: "notice", id: "prompt", level: "info", text: untrack(() => p.turn.prompt!.text), wake: true } : undefined;
    const items = createMemo(() => {
        // With something after it, a quiet turn's "limit reached" is old news: what came next says how things stand.
        const rows = groupBlocks(quietBlocks(shownBlocks(p.turn.blocks), quiet, p.last));
        return wokenBy && rows.length ? [{ kind: "block" as const, block: wokenBy }, ...rows] : rows;
    });
    const segs = createMemo(() => workSegments(items()));
    // Nothing of it to show (its CLI was stopped by a limit before it did anything): no gap for it either.
    const empty = () => quiet && !running() && !items().length;
    // Only what woke it and a line or a card (a limit's): close under the reply before it, as one in that reply's own turn is.
    const attached = () => quiet && !running() && !empty() && !items().some((it) => isWorkRow(it) || (it.kind === "block" && it.block.t === "text"));
    const live = () => running() && p.last && p.state.busy;
    const writing = () => live() && p.state.activity?.label === "Writing";
    // The turn's one indicator, at its end: what's under way now (nothing while the answer streams).
    const line = createMemo(() => (live() ? liveLine({ blocks: p.turn.blocks, activity: p.state.activity, interactions: p.state.interactions, showThinking: prefs.showThinking, cwd: p.state.cwd, home: app.hello?.homeDir, rowsLive: p.rowsLive?.() }) : undefined));
    const lastBlockId = () => p.turn.blocks[p.turn.blocks.length - 1]?.id;
    /** The thought being written: the live line shows it, not a row. */
    const liveThought = (b: ThinkingBlock) => line()?.kind === "think" && b.durationMs === undefined && b.id === lastBlockId();
    const hasWork = () => segs().some((s) => s.kind === "work");
    // Over, and not carried on by a steer (the turn it started, or one after, still runs): its work folds away.
    // A memo, made before the computation below and the work's <Show>: they hear of a change in that order, so
    // the reader's open work is kept open before the <Show> would take it away (and remount it).
    const foldable = createMemo(() => !running() && !p.held);
    const [unfolded, setUnfolded] = createSignal(p.workOpen ?? prefs.expandActivity);
    // The work log's box holds its rows only when they're drawn in it: a turn built finished, or one whose work was
    // folded since. A turn that finishes with its work open keeps its rows where they are (built again in the box,
    // the last turn's rows would all be drawn again as it ends, a long turn's 200 calls in some 160 ms). Set where the
    // work is put away, not read from whether it shows: that dips for a moment as a turn ends with its work kept open.
    // Kept so across a switch to another session and back: built again, it's where the reader left it.
    const flatKey = `${untrack(() => p.state.id)}:${p.turn.id}`;
    const [boxed, setBoxed0] = createSignal(untrack(foldable) && !keptFlat.has(flatKey));
    const setBoxed = (box: boolean) => {
        setBoxed0(box);
        if (box) keptFlat.delete(flatKey);
        else if (keptFlat.add(flatKey).size > KEPT_FLAT) keptFlat.delete(keptFlat.values().next().value!);
    };
    const unfold = (open: boolean) => {
        setUnfolded(open);
        p.onWorkOpen?.(open);
        if (!open && untrack(foldable)) setBoxed(true);
    };
    // Fading out before it folds: the work's last moment on screen, then "Worked for".
    const [folding, setFolding] = createSignal(false);
    /** It finished here, in view of the reader: "Worked for" comes in (not on a turn built finished: a page of them). */
    const [arrived, setArrived] = createSignal(false);
    // Run before DOM effects can remove the work the reader is inspecting.
    // As it finishes, its work stays drawn if it's kept open or fades out first: said by a memo, so what reads it
    // never sees the work gone for a moment before the computation below has set either (it would build the rows again).
    const bridged = createMemo(on(foldable, (value, previous) => previous === false && value && !untrack(unfolded) && (Boolean(p.keepWorkOpen?.()) || motionMs(200) > 0)));
    const [settled, setSettled] = createSignal(false);
    createComputed(on(foldable, (value, previous) => {
        if (!value) (setBoxed(false), setSettled(false));
        if (previous === false && value) setArrived(true);
        if (previous !== false || !value || untrack(unfolded)) return;
        // Read away from the end by the reader: what they read stays put (it folds when they fold it).
        if (p.keepWorkOpen?.()) return void (unfold(true), setSettled(true));
        const ms = motionMs(200);
        if (!ms) return void setBoxed(true);
        setFolding(true);
        setSettled(true);
        const folded = () => (setFolding(false), setBoxed(true));
        setTimeout(() => (article && p.onFold ? p.onFold(article, folded) : folded()), ms);
    }));
    const showWork = () => !foldable() || unfolded() || folding() || (bridged() && !settled());
    // Opened by a click, a long log goes in a screenful at a time: the first rows at once, the rest in the frames after,
    // below them (200 calls drawn in the click took 160 ms). Opened any other way (Find, put back as it was), all at once.
    const [drawnSegs, setDrawnSegs] = createSignal(Infinity);
    let staging = 0;
    const openByClick = () => {
        if (staging) cancelAnimationFrame(staging);
        const total = segs().length;
        if (total <= WORK_FIRST) return unfold(true);
        setDrawnSegs(WORK_FIRST);
        unfold(true);
        const more = () => {
            const next = untrack(drawnSegs) + WORK_MORE;
            if (next >= segs().length || !untrack(unfolded)) return void setDrawnSegs(Infinity);
            setDrawnSegs(next);
            staging = requestAnimationFrame(more);
        };
        staging = requestAnimationFrame(more);
    };
    onCleanup(() => staging && cancelAnimationFrame(staging));
    const drawn = (i: number) => i < drawnSegs();
    // Sent with its work folded (Turn.folded): its rows are there, what they show opened comes whole (session.turn).
    // Asked for as the pointer or focus comes to "Worked for", so it's usually here by the click (a round trip and up to
    // 760 KB over a remote link); else as the work is shown, its rows at once and the rest filled in as it comes.
    const wholeTurn = () => {
        if (p.turn.folded) void loadTurn(handleFor(p.state.id), p.turn.id);
    };
    createEffect(() => {
        if (showWork()) wholeTurn();
    });
    // A match in the work log (or in what was said on the way) opens it.
    createEffect(
        on(findReveal, (r) => {
            if (r?.turnId !== p.turn.id || (r.part === "prompt" && !quiet)) return;
            const has = (it: Item) => (it.kind === "block" ? it.block.id === r.part : it.steps.some((b) => b.id === r.part));
            if (segs().some((s) => (s.kind === "work" ? s.items.some(has) : s.interim && has(s.item)))) (setDrawnSegs(Infinity), unfold(true));
        }),
    );
    // A prompt stopped before anything came still says how it ended (its line is in the reply's place).
    const hasOutput = () => p.turn.blocks.length > 0 || running() || Boolean(p.turn.prompt && END_TEXT[p.turn.status]);
    const lastText = () => {
        for (let i = p.turn.blocks.length - 1; i >= 0; i--) {
            const b = p.turn.blocks[i]!;
            if (b.t === "text") return b.id;
            if (b.t === "tool") return undefined;
        }
        return undefined;
    };
    const reply = () =>
        p.turn.blocks
            .filter((b): b is TextBlock => b.t === "text")
            .map((b) => b.text)
            .join("\n\n");
    const worked = () => workedLabel(p.turn.startedAt, p.turn.endedAt);

    // By position, not by object: the items are rebuilt on every streamed token, the rows mustn't be.
    // `leaving`: what was said on the way (or a compaction, a wake), fading out with the work it's folding away with.
    const renderItem = (it: () => Item, leaving?: () => boolean, folds?: () => boolean) => (
        <Switch>
            <Match when={it().kind === "activity" && (it() as Extract<Item, { kind: "activity" }>)}>
                {(g) => <ActivityGroup tools={g().tools} steps={g().steps} card={g().card} turnRunning={running()} agents={p.agents} flat hideLive={live()} />}
            </Match>
            <Match when={it().kind === "block" && (it() as { block: Block }).block}>
                {(b) => (
                    <Switch>
                        <Match when={b().t === "text" && (b() as TextBlock)}>
                            {(t) => <Markdown text={t().text} streaming={writing() && t().id === lastText()} sessionId={p.state.id} find={t().id} class={leaving?.() ? "msg-agent leaving" : "msg-agent"} />}
                        </Match>
                        <Match when={b().t === "thinking" && (b() as ThinkingBlock)}>{(t) => <Show when={!liveThought(t())}><Thinking block={t()} live={false} /></Show>}</Match>
                        <Match when={b().t === "notice" && (b() as NoticeBlock)}>{(n) => <Notice block={n()} state={p.state} leaving={leaving?.()} row={folds?.() || n() === wokenBy} />}</Match>
                        <Match when={b().t === "compact" && (b() as CompactBlock)}>{(c) => <Compacted block={c()} leaving={leaving?.()} />}</Match>
                        <Match when={b().t === "imported" && (b() as ImportedBlock)}>{(c) => <Imported block={c()} />}</Match>
                        <Match when={b().t === "peer" && (b() as PeerBlock)}>{(m) => <PeerQuote from={m().from} in={p.state.id} text={m().text} find={m().id} reveal={findReveal()?.part === m().id} />}</Match>
                        <Match when={b().t === "shell" && (b() as ShellBlock)}>{(s) => <Shell block={s()} />}</Match>
                    </Switch>
                )}
            </Match>
        </Switch>
    );

    const renderSeg = (seg: () => (typeof segs extends () => (infer S)[] ? S : never), i: number) => (
        <Show
            when={seg().kind === "work"}
            fallback={
                <Show when={!(seg() as { interim: boolean }).interim || (showWork() && drawn(i))}>
                    {renderItem(() => (seg() as { item: Item }).item, () => (seg() as { interim: boolean }).interim && folding(), () => (seg() as { interim: boolean }).interim)}
                </Show>
            }
        >
            <Show when={showWork() && drawn(i)}>
                <div class={`wseg ${folding() ? "leaving" : ""}`}>
                    {/* One quiet line for the run, opening into its steps' rows. */}
                    <WorkRun items={(seg() as { items: Item[] }).items ?? []} hideLive={live()}>
                        <Index each={(seg() as { items: Item[] }).items ?? []}>{(it) => renderItem(it)}</Index>
                    </WorkRun>
                </div>
            </Show>
        </Show>
    );
    // "Worked for": the work log's line.
    const foldButton = () => (
        <button class="tools-head worklog-head fold worked" classList={{ arrived: arrived() }} aria-expanded={unfolded()} onPointerEnter={wholeTurn} onFocus={wholeTurn} onClick={(event) => {
            const toggle = () => (unfolded() ? unfold(false) : openByClick());
            if (p.onToggleWork) p.onToggleWork(event.currentTarget, toggle);
            else toggle();
        }}>
            <span class="num">{worked() ?? "Work log"}</span>
            <ChevronRight size={13} class="chev" data-open={unfolded() || undefined} />
        </button>
    );
    // Who started it, for screen readers: read once (a turn's prompt never changes sender), as a live read here would
    // rebuild the turn's work each time the turn is replaced.
    const said = untrack(() => p.turn.prompt?.from) ? "Another session said" : "You said";
    // How many of its first rows are notices from before its first step (lib/notices.ts).
    const lead = createMemo(() => (hasWork() ? leadingNotices(segs()) : 0));
    // In the box: the steps and what was said on the way, up to the last step; after it, the rest.
    const logged = createMemo(() => {
        const all = segs();
        const end = all.findLastIndex((s) => s.kind === "work") + 1;
        const inside: number[] = [];
        const outside: number[] = [];
        const every: number[] = [];
        for (let n = lead(); n < all.length; n++) {
            const s = all[n]!;
            (n < end && (s.kind === "work" || s.interim) ? inside : outside).push(n);
            every.push(n);
        }
        return { inside, outside, all: every };
    }, undefined, { equals: (a, b) => !!a && a.all.join() === b.all.join() && a.inside.join() === b.inside.join() });

    return (
        <article class={`turn ${p.turn.archived ? "archived" : ""} ${p.turn.imported ? "imported" : ""} ${p.held ? "chained" : ""} ${foldable() ? "done" : ""} ${empty() ? "empty" : ""} ${attached() ? "attached" : ""}`} data-turn={p.turn.id} aria-busy={running()} ref={(el) => (article = el, p.onElement?.(el, p.turn.id))}>
            <Show when={!p.gone?.()}>
            <Show when={p.turn.prompt && !quiet}>
                <h2 class="sr-only" data-find-skip>{said}</h2>
                <UserPrompt turn={p.turn} sessionId={p.state.id} onRewind={p.onRewind} />
            </Show>
            <Show when={hasOutput()}>
                <div class="reply">
                    <h2 class="sr-only" data-find-skip>{running() ? "Cavvy is working" : "Cavvy replied"}</h2>
                    {/* Notices from before its first step, where they happened: above "Worked for". */}
                    <Index each={segs().slice(0, lead())}>{(seg, i) => renderSeg(seg, i)}</Index>
                    <Show when={foldable() && hasWork() && !folding()}>
                        {/* The design's work log: its line, and opened, its rows on a rail. What isn't work (a plan's card,
                            a notice) stays out of it, after it, as it shows with the work folded. The line is the same
                            element either way, so a click keeps it where it was. */}
                        <div class="worklog" data-open={(boxed() && showWork()) || undefined}>
                            {foldButton()}
                            <Show when={boxed() && showWork()}>
                                <div class="worklog-body">
                                    <For each={logged().inside}>{(n) => renderSeg(() => segs()[n]!, n)}</For>
                                </div>
                            </Show>
                        </div>
                    </Show>
                    {/* Keyed by place: what stays out of the box is the same row in either case, not built again. */}
                    <For each={boxed() && hasWork() ? logged().outside : logged().all}>{(n) => renderSeg(() => segs()[n]!, n)}</For>
                    <Show when={foldable() && !p.turn.archived && !p.turn.imported}>
                        <ChangesCard turn={p.turn} cwd={p.state.cwd} branch={p.state.branch} sessionId={p.state.id} busy={p.state.busy} agents={p.agents} provider={p.state.model?.provider} />
                    </Show>
                    <Show when={foldable() && p.turn.prompt}>
                        {/* An error's card says how the turn ended: no second line under it. */}
                        <Show when={END_TEXT[p.turn.status] && !(p.turn.status === "error" && hasErrorCard(p.turn.blocks))}>
                            <div class={`stopped end-note end-${p.turn.status}`} role="status" data-find-skip>
                                <span class="stopped-line" />
                                <span class="stopped-label">
                                    <Square size={9} fill="currentColor" stroke-width={0} />
                                    {p.turn.status === "aborted" ? stoppedText(p.turn, p.state) : END_TEXT[p.turn.status]}
                                </span>
                                <span class="stopped-line" />
                            </div>
                        </Show>
                        <Show when={reply().trim() || (!onlyLimit(p.turn.blocks) && ((p.onFork && !p.turn.archived) || p.turn.endedAt))}>
                        <div class="turn-foot" data-find-skip>
                            <Show when={reply().trim()}>
                                <CopyButton text={reply} label="Copy response" />
                            </Show>
                            <Show when={p.onFork && !p.turn.archived}>
                                <button class="icon-btn" {...tip("Fork from here")} aria-label="Fork from here" onClick={() => p.onFork?.()}>
                                    <GitFork size={14} />
                                </button>
                            </Show>
                            {/* When the response came in. */}
                            <Show when={p.turn.endedAt}>
                                {(at) => (
                                    <time class="turn-time" dateTime={new Date(at()).toISOString()} {...tip(new Date(at()).toLocaleString())}>
                                        {promptTime(at())}
                                    </time>
                                )}
                            </Show>
                        </div>
                        </Show>
                    </Show>
                    <Show when={live()}>
                        <LiveLine state={line()} />
                    </Show>
                </div>
            </Show>
            </Show>
        </article>
    );
}
