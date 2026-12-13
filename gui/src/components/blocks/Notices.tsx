// A notice, drawn as what it is (#426): the UI explains, not words. An account switch is one centred line between
// turns; a CLI's compaction is a rule across the column; info is one quiet line (a CLI's logo as its icon); a warning
// is an amber pill with its title, what the CLI said folded under it; an error is a red card with one short sentence
// and what to do (a plan's limit, with when it picks up again). lib/notices.ts says what each reads as (find counts
// that), here is how it's drawn.

import { createEffect, createMemo, createSignal, For, Index, Match, on, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { AlertCircle, AlertTriangle, BellRing, MessageCircleCheck, ChevronRight, CircleStop, ExternalLink, Hourglass, Info } from "lucide-solid";
import { stoppedTasksTip, switchMeaning, switchWord, type AccountInfo, type NoticeBlock, type SessionState, type StoppedTask } from "@shared/protocol";
import { codeRuns, COMPACTED_LABEL, errorParts, isLatestLimitCard, noticeKind, untilLabel, waitingResume, warnParts } from "../../lib/notices";
import { limitAlternatives, until } from "../../lib/limits";
import { now } from "../../lib/clock";
import { copyText, openExternal } from "../../lib/platform";
import { app, handleFor, reportError, rpc, toast } from "../../state/app";
import { findReveal } from "../../state/ui";
import { ProviderIcon } from "../ui/ProviderIcon";

const CLI_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };
const cliName = (id: string) => CLI_NAMES[id] ?? app.providers.find((p) => p.id === id)?.name ?? id;

/** Text with `code` in it, as code. */
function Runs(p: { text: string }) {
    // Read in the markup, not in the callback: a title that changes (a limit's, once the line under it says when) is drawn again.
    return <Index each={codeRuns(p.text)}>{(run, i) => (i % 2 ? <code>{run()}</code> : <>{run()}</>)}</Index>;
}

/** Whether an element's text is cut short (an ellipsis): checked as it's laid out, and whenever its size changes. */
function useCut(el: () => HTMLElement | undefined) {
    const [cut, setCut] = createSignal(false);
    onMount(() => {
        const e = el();
        if (!e) return;
        const check = () => setCut(e.scrollWidth > e.clientWidth + 1);
        const ro = new ResizeObserver(check);
        ro.observe(e);
        requestAnimationFrame(check);
        onCleanup(() => ro.disconnect());
    });
    return cut;
}

/** Opens when find lands in it. */
function onFound(id: () => string, open: () => void) {
    createEffect(on(findReveal, (r) => r?.part === id() && open()));
}

/** A /goal verdict starts with its own mark (src/agent/goal.ts): shown as an icon instead. */
const GOAL_MARK = /^([◎✓✗]) /;

/** Info: one quiet line, the CLI's logo its icon. Cut short, it opens on click (or when find lands in it). */
function InfoLine(p: { block: NoticeBlock; leaving?: boolean; row?: boolean }) {
    let tx: HTMLSpanElement | undefined;
    const mark = () => GOAL_MARK.exec(p.block.text)?.[1];
    // Without a closing list of terminal commands ("(/tasks shows them, …)"): here the side panel has them.
    const text = () => (mark() ? p.block.text.slice(2) : p.block.text).replace(/ \(\/tasks [^)]*\)\.$/, ".");
    const cut = useCut(() => tx);
    const [open, setOpen] = createSignal(false);
    const long = () => cut() || open() || Boolean(p.block.details?.length);
    onFound(() => p.block.id, () => setOpen(true));
    const toggle = () => long() && setOpen(!open());
    return (
        <div class={`notice nt ${long() ? "long" : ""} ${open() ? "open" : ""} ${mark() === "✓" ? "goal-met" : ""} ${p.block.wake ? "wake" : ""} ${p.row && p.block.wake ? "row" : ""} ${p.leaving ? "leaving" : ""}`} data-open={open() || undefined} data-find={p.block.id}>
            <div
                class={`notice-line ${long() ? "" : "notice-static"}`}
                role={long() ? "button" : "note"}
                tabIndex={long() ? 0 : undefined}
                aria-expanded={long() ? open() : undefined}
                onClick={toggle}
                onKeyDown={(e) => {
                    if (e.key !== "Enter" && e.key !== " ") return;
                    e.preventDefault();
                    toggle();
                }}
            >
                {/* A goal's check: the design's mark in words (◎ checking, ✓ met, ✗ not met). */}
                <Show
                    when={!p.block.source && !p.block.wake && mark()}
                    fallback={
                        <span class={`ic ${p.block.source ? "logo" : ""}`} title={p.block.source ? cliName(p.block.source) : undefined}>
                            <Show when={p.block.source} fallback={p.block.wake ? <BellRing size={13} aria-hidden="true" /> : <Info size={13} />}>
                                {(s) => <ProviderIcon id={s()} size={13} />}
                            </Show>
                        </span>
                    }
                >
                    {(m) => (
                        <span class="notice-verdict" data-verdict={m() === "✓" ? "met" : m() === "✗" ? "unmet" : "checking"} aria-hidden="true">
                            {m()}
                        </span>
                    )}
                </Show>
                <span class="tx" ref={tx}>
                    <Runs text={text()} />
                </span>
                <Show when={long()}>
                    <ChevronRight size={12} class="chev" data-open={open() || undefined} aria-hidden="true" />
                </Show>
            </div>
            <Show when={open() && p.block.details?.length}>
                <p class="notice-detail">
                    <For each={p.block.details}>{(d) => <span><span class="sr-only">{"\n"}</span>{d}</span>}</For>
                </p>
            </Show>
        </div>
    );
}

/** A warning: a compact amber pill with its title; what the CLI said (and its link) folds under it. */
function WarnPill(p: { block: NoticeBlock }) {
    let title: HTMLSpanElement | undefined;
    const parts = createMemo(() => warnParts(p.block, now()));
    const cut = useCut(() => title);
    const [open, setOpen] = createSignal(false);
    const hasBody = () => Boolean(parts().body || p.block.link || p.block.details?.length);
    const folds = () => hasBody() || cut() || open();
    onFound(() => p.block.id, () => setOpen(true));
    const host = () => {
        try {
            return new URL(p.block.link!).host;
        } catch {
            return "";
        }
    };
    const toggle = () => folds() && setOpen(!open());
    // One element whether it folds or not (it starts to once its title is found cut short): what measures it stays.
    const head = (): JSX.Element => (
        <div
            class="notice-pill nw-h"
            role={folds() ? "button" : undefined}
            tabIndex={folds() ? 0 : undefined}
            aria-expanded={folds() ? open() : undefined}
            onClick={toggle}
            onKeyDown={(e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                toggle();
            }}
        >
            <AlertTriangle size={12} />
            <span class="nw-title" ref={title}>
                <Runs text={parts().title} />
            </span>
            <Show when={p.block.source}>
                {(s) => (
                    <span class="nw-src" title={cliName(s())} data-find-skip>
                        <ProviderIcon id={s()} size={13} />
                        <span class="sr-only">{` · ${cliName(s())}`}</span>
                    </span>
                )}
            </Show>
            <Show when={folds()}>
                <ChevronRight size={12} class="chev" data-open={open() || undefined} />
            </Show>
        </div>
    );
    return (
        <div class={`notice notice-warn nw ${open() ? "open" : ""}`} data-open={open() || undefined} data-find={p.block.id}>
            {head()}
            {/* Drawn once it's open: folded, only the title reads (find opens it to a match in what's under it). */}
            <Show when={hasBody() && open()}>
                <div class="notice-detail nw-body">
                    <Show when={parts().body}>
                        {(b) => (
                            <p>
                                <span class="sr-only">{"\n"}</span>
                                <Runs text={b()} />
                            </p>
                        )}
                    </Show>
                    <Show when={p.block.details?.length}>
                        <ul class="nw-details">
                            <For each={p.block.details}>{(d) => <li class="truncate" title={d}><span class="sr-only">{"\n"}</span>{d}</li>}</For>
                        </ul>
                    </Show>
                    <Show when={p.block.link}>
                        <div class="row" data-find-skip>
                            <a
                                class="nlink"
                                href={p.block.link}
                                title={p.block.link}
                                onClick={(e) => {
                                    e.preventDefault();
                                    void openExternal(p.block.link!);
                                }}
                            >
                                Docs <span class="host">{host()}</span>
                                <ExternalLink size={12} />
                            </a>
                        </div>
                    </Show>
                </div>
            </Show>
        </div>
    );
}

/**
 * An error: a red card, never cut short: one short sentence, what was said with it, and what to do. A plan's limit
 * has an hourglass; while the session waits to pick up again by itself, it says when, and can call that off.
 */
function ErrorCard(p: { block: NoticeBlock; state?: SessionState }) {
    const limit = () => p.block.limit;
    const lastTurn = () => (p.state ? handleFor(p.state.id)?.view.turns.at(-1)?.blocks : undefined);
    const latest = createMemo(() => isLatestLimitCard(p.block, lastTurn()));
    const resume = createMemo(() => (latest() && p.state?.schedules?.length ? waitingResume(p.block, lastTurn(), p.state.schedules) : undefined));
    // The time is said once: by the line under the title while the session waits to continue, else by the title.
    const parts = createMemo(() => errorParts(p.block, now(), Boolean(resume())));
    const [copied, setCopied] = createSignal(false);
    return (
        <div class={`errcard ${limit() ? "errcard-limit" : ""}`} data-retried={(limit() && !latest()) || undefined} data-find={p.block.id}>
            <div class="errcard-head">
                <Show when={limit()} fallback={<AlertCircle size={15} />}>
                    <Hourglass size={15} />
                </Show>
                <span class="errcard-what">
                    <Runs text={parts().title} />
                </span>
            </div>
            <Show when={resume()}>
                {(r) => (
                    <p class="errcard-detail" data-find-skip>
                        Continues at {untilLabel(r().nextAt, now())}
                        <Show when={r().nextAt - now() >= 60_000}> · in {until(r().nextAt, now())}</Show>
                    </p>
                )}
            </Show>
            <Show when={parts().body}>
                {(b) => (
                    <p class="errcard-detail">
                        <span class="sr-only">{"\n"}</span>
                        <span class={p.block.title ? undefined : "mono"}>
                            <Runs text={b()} />
                        </span>
                    </p>
                )}
            </Show>
            <Show
                when={limit()}
                fallback={
                    <div class="errcard-actions" data-find-skip>
                        <button
                            class="copy-btn btn btn-sm btn-ghost"
                            onClick={async () => {
                                if (await copyText(p.block.text)) {
                                    setCopied(true);
                                    setTimeout(() => setCopied(false), 1400);
                                }
                            }}
                        >
                            {copied() ? "Copied" : "Copy the error"}
                        </button>
                    </div>
                }
            >
                {(l) => <LimitActions provider={l().provider} accountId={l().accountId} resetsAt={l().resetsAt} state={p.state} latest={latest()} resume={resume()?.id} />}
            </Show>
        </div>
    );
}

/**
 * What the latest limit's card offers, when there's something to do, while the session is still on the account that's
 * out and it isn't past its reset: another account (the plan meter's switch: a new CLI thread with this conversation,
 * and the message sent again); and whether it picks up again once the limit resets: "Don't continue" while it waits
 * to, "Continue after the limit resets" (in the same place, so a slip is undone there) once it doesn't. Earlier cards
 * from the same stretch on the limit offer nothing: the latest one says it. Nothing to do: no row.
 */
function LimitActions(p: { provider: string; accountId: string; resetsAt?: number; state?: SessionState; latest: boolean; resume?: string }) {
    const [accounts, setAccounts] = createSignal<AccountInfo[]>([]);
    const [switching, setSwitching] = createSignal(false);
    const [toggling, setToggling] = createSignal(false);
    const current = () => p.state && (p.state.accounts?.[p.provider] ?? "default") === p.accountId && p.state.model?.provider === p.provider;
    // A memo: it reads the clock, and what follows should run when its answer changes, not at each tick.
    const live = createMemo(() => p.latest && Boolean(current()) && (p.resetsAt === undefined || p.resetsAt > now()));
    // The CLI's accounts as the app lists them, once it has (a named instance, codex@work, has its CLI's): one added or
    // signed in while the card is up (Settings) is offered too.
    // (JSON.stringify gives undefined for a list not there yet.)
    const listed = createMemo(() => JSON.stringify(app.providers.find((x) => x.id === p.provider.split("@")[0])?.agentCli?.accounts?.map((a) => [a.id, a.name, a.signedIn])));
    // Asked each time the card has something to offer, and when those accounts change (as the plan meter asks once a
    // limit is reached): only a signed-in account helps. A window that has just loaded asks once it has them.
    createEffect(
        on(() => live() && listed(), (on) => {
            if (!on) return;
            let active = true;
            void rpc
                .call("accounts.list", { provider: p.provider, refresh: true })
                .then((items) => active && setAccounts(items))
                .catch(() => undefined);
            onCleanup(() => (active = false));
        }),
    );
    const others = () => (live() ? limitAlternatives(accounts(), p.accountId) : []);
    async function switchTo(id: string) {
        if (!p.state) return;
        setSwitching(true);
        try {
            await rpc.call("session.setAccount", { id: p.state.id, provider: p.provider, accountId: id });
            toast("Account switched. Send your message again.", "info");
        } catch (error) {
            reportError(error);
        } finally {
            setSwitching(false);
        }
    }
    // A reset time to wait for, on the account that's out: the server checks it all again (Runtime.resumeAfterLimit).
    const canResume = () => !p.resume && live() && p.resetsAt !== undefined;
    async function toggleResume() {
        if (!p.state) return;
        setToggling(true);
        try {
            if (p.resume) await rpc.call("session.schedule", { id: p.state.id, scheduleId: p.resume, action: "delete" });
            else await rpc.call("session.resumeAfterLimit", { id: p.state.id });
        } catch (error) {
            reportError(error);
        } finally {
            setToggling(false);
        }
    }
    return (
        <Show when={others().length || p.resume || canResume()}>
            <div class="errcard-actions" data-find-skip>
                <For each={others()}>
                    {(a) => (
                        <button class="btn btn-sm btn-primary" disabled={(p.state?.busy && !p.state.activity?.idle) || switching()} title="Starts a new CLI thread with this conversation; send your message again" onClick={() => void switchTo(a.id)}>
                            Use {a.name} account
                        </button>
                    )}
                </For>
                <Show when={p.resume || canResume()}>
                    <button class="btn btn-sm" disabled={toggling()} title={p.resume ? "Wait for your next message instead" : "Pick up where it left off once the limit resets"} onClick={() => void toggleResume()}>
                        {p.resume ? "Don't continue" : "Continue after the limit resets"}
                    </button>
                </Show>
            </div>
        </Show>
    );
}

/**
 * An account switch, between turns: neither yours nor the reply, so one centred line across the column, hairlines
 * either side. Who, and one word for how the conversation goes on; the tooltip (and a screen reader) has the rest.
 * Background work its restart stopped is a second line: one task by its description (Codex's by its command), cut
 * short; two or more by their count.
 */
function SwitchLine(p: { block: NoticeBlock }) {
    const a = () => p.block.account!;
    const stopped = () => a().stopped ?? [];
    const meaning = () => switchMeaning(a());
    return (
        <div class="ev" data-find={p.block.id}>
            <div class="ev-line">
                <span class="ev-h" tabIndex={0} title={meaning()}>
                    <span class="prov" aria-hidden="true">
                        <ProviderIcon id={a().provider} size={14} />
                    </span>
                    <span class="ev-t" aria-hidden="true">
                        <b>
                            {a().cli} · {a().name}
                        </b>{" "}
                        <span class="how">{switchWord(a().how)}</span>
                    </span>
                    <span class="sr-only" data-find-skip>
                        {meaning()}
                    </span>
                </span>
            </div>
            <Show when={stopped().length}>
                <StoppedLine provider={a().provider} tasks={stopped()} under />
            </Show>
        </div>
    );
}

/** What a switch's restart stopped: under its line, or (`under` unset: said after a message came) a line of its own. */
function StoppedLine(p: { provider: string; tasks: StoppedTask[]; under?: boolean }) {
    const tip = () => stoppedTasksTip(p.provider, p.tasks);
    return (
        <div class="ev-sub" tabIndex={0} title={tip()}>
            <Show when={p.under}>
                <span class="sr-only">{"\n"}</span>
            </Show>
            <CircleStop size={12} aria-hidden="true" />
            <span class="n" aria-hidden="true">
                {p.tasks.length === 1 ? "Stopped: " : `${p.tasks.length} tasks stopped`}
            </span>
            <Show when={p.tasks.length === 1}>
                <span class={`what ${p.provider === "codex" ? "mono" : ""}`} aria-hidden="true">
                    {p.tasks[0]!.label}
                </span>
            </Show>
            <span class="sr-only" data-find-skip>
                {tip()}
            </span>
        </div>
    );
}

/** A CLI compacted its context: a rule across the column with its label, as Cavvy's own compaction (no summary to show). */
function CompactedLine(p: { block: NoticeBlock; leaving?: boolean }) {
    return (
        <div class={`rule compacted ${p.leaving ? "leaving" : ""}`} data-find={p.block.id}>
            <div class="rule-line" title={p.block.text}>
                <span class="stopped-line" />
                <span class="rule-label">{COMPACTED_LABEL}</span>
                <span class="stopped-line" />
            </div>
        </div>
    );
}

function AnsweredQuestion(p: { block: NoticeBlock }) {
    let row!: HTMLDetailsElement;
    onFound(() => p.block.id, () => (row.open = true));
    return (
        <details ref={row} class="answered-question" data-find={p.block.id}>
            <summary>
                <MessageCircleCheck size={16} />
                You chose <strong>{p.block.text}</strong>
                <ChevronRight size={13} />
            </summary>
            <div>{p.block.answeredQuestion}</div>
        </details>
    );
}

/** A notice block, drawn as what it is (lib/notices.ts noticeKind). */
/**
 * `leaving`: a compaction or a wake, fading out with the work it folds away with (TurnView). `row`: it folds with
 * the work, so a wake is a line among its steps: their edge, their size, no icon.
 */
export function Notice(p: { block: NoticeBlock; state?: SessionState; leaving?: boolean; row?: boolean }) {
    const kind = () => noticeKind(p.block);
    return (
        <Switch fallback={<InfoLine block={p.block} leaving={p.leaving} row={p.row} />}>
            <Match when={p.block.answeredQuestion}>
                <AnsweredQuestion block={p.block} />
            </Match>
            <Match when={kind() === "switch"}>
                <SwitchLine block={p.block} />
            </Match>
            <Match when={kind() === "stopped"}>
                <div class="ev" data-find={p.block.id}>
                    <StoppedLine provider={p.block.stopped!.provider} tasks={p.block.stopped!.tasks} />
                </div>
            </Match>
            <Match when={kind() === "compacted"}>
                <CompactedLine block={p.block} leaving={p.leaving} />
            </Match>
            <Match when={kind() === "error"}>
                <ErrorCard block={p.block} state={p.state} />
            </Match>
            <Match when={kind() === "warn"}>
                <WarnPill block={p.block} />
            </Match>
        </Switch>
    );
}
