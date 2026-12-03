// A pull request's Checks: the head commit's, failing first. A GitHub Actions job has its log (its last lines,
// searchable), a failed one Re-run, and its workflow Re-run failed jobs.

import { createEffect, createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { ChevronRight, CircleCheck, CircleDashed, CircleMinus, CircleX, Search } from "lucide-solid";
import type { GhCheck } from "@shared/protocol";
import { Spinner } from "../ui/bits";
import { openExternal } from "../../lib/platform";
import { escapeHtml } from "../../lib/markdown";
import { checkGroup, checksInOrder, checkStatus, quoteCheck, took, type CheckGroup } from "../../lib/github-format";
import { checkLog, failureOf } from "../../state/github";
import { usePr } from "./context";
import { orToast } from "./Conversation";
import { pageKeys } from "./keys";

const GROUP: Record<CheckGroup, string> = { failing: "Failing", pending: "Pending", passing: "Passing", skipped: "Skipped" };

export function CheckIcon(p: { check: Pick<GhCheck, "status">; size?: number }) {
    const g = () => checkGroup(p.check);
    const s = p.size ?? 14;
    return (
        <span class="gh-check-icon" data-group={g()}>
            <Show when={g() === "failing"}>
                <CircleX size={s} />
            </Show>
            <Show when={g() === "pending"}>
                <CircleDashed size={s} />
            </Show>
            <Show when={g() === "passing"}>
                <CircleCheck size={s} />
            </Show>
            <Show when={g() === "skipped"}>
                <CircleMinus size={s} />
            </Show>
        </span>
    );
}

/** A check's log: its last lines, searchable with ⌘F while it's open. */
function Log(p: { check: GhCheck }) {
    const view = usePr();
    const [log] = createResource(
        () => p.check.id,
        async (id) => {
            try {
                return { log: await checkLog(id) };
            } catch (e) {
                return { error: failureOf(e) };
            }
        },
    );
    const [q, setQ] = createSignal("");
    const [finding, setFinding] = createSignal(false);
    let input: HTMLInputElement | undefined;
    let pre: HTMLPreElement | undefined;
    const lines = createMemo(() => (log()?.log?.text ?? "").replace(/\n$/, "").split("\n"));
    const matches = createMemo(() => {
        const needle = q().trim().toLowerCase();
        return needle ? lines().reduce<number[]>((out, l, i) => (l.toLowerCase().includes(needle) ? (out.push(i), out) : out), []) : [];
    });
    const [at, setAt] = createSignal(0);
    const html = createMemo(() => {
        const needle = q().trim();
        const hit = new Set(matches());
        const cur = matches()[at()];
        // Found in the text as it's drawn (escaped), so a mark never splits an entity.
        const re = needle ? new RegExp(escapeHtml(needle).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi") : undefined;
        return lines()
            .map((l, i) => {
                const text = escapeHtml(l);
                return `<span class="gh-log-line${i === cur ? " cur" : ""}">${(re && hit.has(i) ? text.replace(re, (m) => `<mark>${m}</mark>`) : text) || " "}</span>`;
            })
            .join("\n");
    });
    const go = (by: number) => {
        const n = matches().length;
        if (!n) return;
        setAt((a) => (a + by + n) % n);
        requestAnimationFrame(() => pre?.querySelector(".gh-log-line.cur")?.scrollIntoView({ block: "center" }));
    };
    onMount(() => {
        const find = () => {
            setFinding(true);
            requestAnimationFrame(() => (input?.focus(), input?.select()));
            return true;
        };
        pageKeys.find = find;
        onCleanup(() => {
            if (pageKeys.find === find) delete pageKeys.find;
        });
    });
    // A log is read from its end: that's where a failure says what failed.
    createEffect(() => log()?.log && requestAnimationFrame(() => pre && (pre.scrollTop = pre.scrollHeight)));
    const expired = () => log()?.error?.code === "not_found";
    return (
        <div class="gh-log">
            <Show when={log()} fallback={<p class="gh-log-note"><Spinner size={12} /> Reading the log…</p>}>
                <Show
                    when={log()!.log}
                    fallback={
                        <p class="gh-log-note selectable" role="alert">
                            {expired() ? "The log has expired." : log()!.error!.message}{" "}
                            <Show when={p.check.url}>
                                <button class="link-btn" onClick={() => void openExternal(p.check.url!)}>
                                    Details
                                </button>
                            </Show>
                        </p>
                    }
                >
                    {(l) => (
                        <>
                            <div class="gh-log-bar">
                                <Show when={finding()} fallback={<span class="gh-log-cut">{l().cut ? `The last ${lines().length.toLocaleString()} lines` : `${lines().length.toLocaleString()} lines`}</span>}>
                                    <label class="rv-search gh-log-find">
                                        <Search size={13} />
                                        <input
                                            ref={input}
                                            value={q()}
                                            placeholder="Find in the log"
                                            aria-label="Find in the log"
                                            spellcheck={false}
                                            onInput={(e) => (setQ(e.currentTarget.value), setAt(0), requestAnimationFrame(() => pre?.querySelector(".gh-log-line.cur")?.scrollIntoView({ block: "center" })))}
                                            onKeyDown={(e) => {
                                                if (e.key === "Enter") (e.preventDefault(), go(e.shiftKey ? -1 : 1));
                                                else if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), setFinding(false), setQ(""));
                                            }}
                                        />
                                        <span class="gh-log-count num">{q().trim() ? `${matches().length ? at() + 1 : 0} of ${matches().length}` : ""}</span>
                                    </label>
                                </Show>
                                <span class="grow" />
                                <Show when={checkGroup(p.check) === "failing" && !view.readOnly()}>
                                    <button class="btn btn-sm btn-ghost" title="Put the failing lines in the message box of the session working on this pull request" onClick={() => view.send(quoteCheck(p.check.name, l().text))}>
                                        Send to session
                                    </button>
                                </Show>
                                <Show when={l().url ?? p.check.url}>
                                    {(url) => (
                                        <button class="link-btn" onClick={() => void openExternal(url())}>
                                            Open full log
                                        </button>
                                    )}
                                </Show>
                            </div>
                            <pre ref={pre} class="gh-log-text selectable mono gh-scroll" tabIndex={0} innerHTML={html()} />
                        </>
                    )}
                </Show>
            </Show>
        </div>
    );
}

function CheckRow(p: { check: GhCheck }) {
    const view = usePr();
    const [open, setOpen] = createSignal(false);
    const c = () => p.check;
    return (
        <li class="gh-check" data-group={checkGroup(c())}>
            <div class="gh-check-row">
                <Show when={c().hasLog} fallback={<span class="gh-check-fold" />}>
                    <button class="gh-check-fold" aria-expanded={open()} aria-label={open() ? `Hide the log of ${c().name}` : `Show the log of ${c().name}`} onClick={() => setOpen(!open())}>
                        <ChevronRight size={13} class="chev" data-open={open() || undefined} />
                    </button>
                </Show>
                <CheckIcon check={c()} />
                <span class="gh-check-name truncate selectable" title={c().name}>
                    {c().name}
                </span>
                <span class="gh-check-status">{checkStatus(c())}</span>
                <Show when={c().required}>
                    <span class="tag">Required</span>
                </Show>
                <span class="grow" />
                <Show when={took(c())}>
                    <span class="gh-check-took num">{took(c())}</span>
                </Show>
                <Show when={c().hasLog}>
                    <button class="btn btn-sm btn-ghost" aria-expanded={open()} onClick={() => setOpen(!open())}>
                        Log
                    </button>
                </Show>
                <Show when={c().canRerun && !view.readOnly()}>
                    <button class="btn btn-sm" onClick={() => orToast(view.act({ kind: "rerunCheck", check: c().id }))}>
                        Re-run
                    </button>
                </Show>
                <Show when={c().url}>
                    <button class="link-btn" onClick={() => void openExternal(c().url!)}>
                        Details
                    </button>
                </Show>
            </div>
            <Show when={open()}>
                <Log check={c()} />
            </Show>
        </li>
    );
}

export function Checks() {
    const view = usePr();
    const checks = () => view.pr().checks;
    /** Each group's checks under their workflow (or app), in the order GitHub gave. */
    const groups = createMemo(() =>
        checksInOrder(checks().items).map((g) => {
            const flows: { name: string; run?: string; items: GhCheck[] }[] = [];
            for (const c of g.items) {
                const name = c.workflow ?? c.app ?? "";
                const last = flows.at(-1);
                if (last && last.name === name && last.run === c.runId) last.items.push(c);
                else flows.push({ name, run: c.runId, items: [c] });
            }
            return { ...g, flows };
        }),
    );
    return (
        <div class="gh-checks gh-scroll">
            <Show when={checks().items.length} fallback={<div class="blank"><p class="blank-title">No checks on this commit</p></div>}>
                <For each={groups()}>
                    {(g) => (
                        <section class="gh-check-group" aria-label={GROUP[g.group]}>
                            <h3 class="gh-check-group-head">
                                {GROUP[g.group]} <span class="num">{g.items.length}</span>
                            </h3>
                            <For each={g.flows}>
                                {(f) => (
                                    <div class="gh-check-flow">
                                        <Show when={f.name}>
                                            <div class="gh-check-flow-head">
                                                <span class="truncate">{f.name}</span>
                                                <span class="grow" />
                                                <Show when={g.group === "failing" && f.run && f.items.some((c) => c.canRerun) && !view.readOnly()}>
                                                    <button class="btn btn-sm" onClick={() => orToast(view.act({ kind: "rerunFailed", run: f.run! }))}>
                                                        Re-run failed jobs
                                                    </button>
                                                </Show>
                                            </div>
                                        </Show>
                                        <ul class="gh-check-list">
                                            <For each={f.items}>{(c) => <CheckRow check={c} />}</For>
                                        </ul>
                                    </div>
                                )}
                            </For>
                        </section>
                    )}
                </For>
                <Show when={checks().more}>
                    <p class="gh-log-note">
                        More checks on GitHub ·{" "}
                        <button class="link-btn" onClick={() => void openExternal(`${view.pr().url}/checks`)}>
                            Open on GitHub
                        </button>
                    </p>
                </Show>
            </Show>
        </div>
    );
}
