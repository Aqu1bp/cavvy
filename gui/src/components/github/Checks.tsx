// The checks: by workflow, what failed first, when each ran beside the others, and a failed one's log in place.
import { createSignal, For, Show } from "solid-js";
import { ChevronRight, RotateCcw } from "lucide-solid";
import type { GhCheck, GhPull } from "@shared/protocol";
import { checkGroups, checksTotal, checkWords, timeline, type Job } from "../../lib/github";
import { now } from "../../lib/clock";
import { duration, plural, stripAnsi } from "../../lib/format";
import { openExternal } from "../../lib/platform";
import { act, checkLog, doing, failureOf, type Place } from "../../state/github";
import { CopyButton, Spinner } from "../ui/bits";
import { CheckIcon } from "./bits";

export function Checks(p: { place: Place; pull: GhPull; onJob: (job: Job) => void }) {
    const all = () => p.pull.checkRuns;
    const groups = () => checkGroups(all());
    const pending = () => all().some((c) => c.status === "pending");
    const line = () => timeline(all(), pending() ? now() : 0);
    const failed = () => all().filter((c) => c.status === "failed");
    const runs = () => [...new Set(failed().flatMap((c) => (c.run ? [c.run] : [])))];
    const [asked, setAsked] = createSignal(false);
    const again = () => {
        setAsked(true);
        doing(Promise.all(runs().map((run) => act(p.place, p.pull.number, { do: "rerun", run }))).finally(() => setAsked(false)));
    };
    return (
        <div class="gh-checks">
            <Show when={all().length} fallback={<div class="gh-empty"><p>No checks on this commit</p></div>}>
                <header class="gh-checks-head">
                    <div>
                        <h2>{p.pull.checks ? checkWords(p.pull.checks) : plural(all().length, "check")}</h2>
                        <Show when={line()}>{(l) => <span class="gh-dim">{pending() ? "Running for" : "Took"} {duration(l().to - l().from)}</span>}</Show>
                    </div>
                    <span class="grow" />
                    <Show when={p.pull.checks?.failed}>
                        <Show when={runs().length && p.pull.about.canWrite}><button class="btn btn-sm" disabled={asked()} onClick={again}><Show when={asked()} fallback={<RotateCcw size={13} />}><Spinner size={12} /></Show>Run failed again</button></Show>
                        <button class="btn btn-sm btn-primary" onClick={() => p.onJob("checks")}>Fix with an agent</button>
                    </Show>
                </header>
                <Show when={p.pull.checks}>{(c) => <div class="gh-checkbar" aria-hidden="true"><For each={["passed", "failed", "pending"] as const}>{(k) => <Show when={c()[k]}><i data-tone={k} style={{ "flex-grow": c()[k] }} /></Show>}</For><span class="sr-only">{checksTotal(c())}</span></div>}</Show>
                <For each={groups()}>{(g) => (
                    <section class="gh-check-group">
                        <h3>{g.name}</h3>
                        <div class="gh-rows"><For each={g.checks}>{(c) => <Check place={p.place} check={c} bar={line()?.at(c)} />}</For></div>
                    </section>
                )}</For>
                <Show when={p.pull.moreChecks}><p class="rv-more">{plural(p.pull.moreChecks!, "more check")} <button class="link-btn" onClick={() => void openExternal(`${p.pull.url}/checks`)}>on GitHub</button></p></Show>
            </Show>
        </div>
    );
}

function Check(p: { place: Place; check: GhCheck; bar?: { left: number; width: number } }) {
    const c = () => p.check;
    const [open, setOpen] = createSignal(false);
    const [log, setLog] = createSignal<{ text?: string; error?: string }>();
    /** Its log says why it failed: only a failed one's is read here. */
    const readable = () => Boolean(c().job) && c().status === "failed";
    const read = () => {
        setLog(undefined);
        checkLog(p.place, c().job!).then((text) => setLog({ text: stripAnsi(text) }), (e) => setLog({ error: failureOf(e).text }));
    };
    const click = () => {
        if (!readable()) return void (c().url && openExternal(c().url!));
        setOpen(!open());
        if (open() && !log()?.text) read();
    };
    const took = () => (c().startedAt && c().endedAt && c().endedAt! > c().startedAt! ? duration(c().endedAt! - c().startedAt!) : c().status === "pending" && c().startedAt ? duration(Math.max(0, now() - c().startedAt!)) : "");
    return (
        <div class="gh-check" data-open={open() || undefined}>
            <button class="gh-check-row" aria-expanded={readable() ? open() : undefined} title={readable() ? undefined : "Open on GitHub"} onClick={click}>
                <CheckIcon status={c().status} />
                <span class="gh-check-name"><span class="truncate">{c().name}</span><Show when={c().required}><span class="tag">Required</span></Show><Show when={c().note}><span class="gh-dim truncate">{c().note}</span></Show></span>
                <Show when={p.bar} fallback={<span />}>{(b) => <span class="gh-gantt" aria-hidden="true"><i data-status={c().status} style={{ left: `${b().left}%`, width: `${b().width}%` }} /></span>}</Show>
                <span class="gh-check-took">{took()}</span>
                <ChevronRight size={13} class="chev" data-open={open() || undefined} style={{ visibility: readable() ? undefined : "hidden" }} />
            </button>
            <Show when={open()}>
                <div class="gh-log">
                    <Show when={log()} fallback={<div class="gh-log-wait"><Spinner size={12} />Reading the log…</div>}>
                        <Show when={log()!.text !== undefined} fallback={<div class="gh-log-wait" role="alert">{log()!.error}<button class="link-btn" onClick={read}>Try again</button></div>}>
                            <pre class="mono selectable" tabIndex={0} ref={(el) => requestAnimationFrame(() => (el.scrollTop = el.scrollHeight))}>{log()!.text || "The log is empty."}</pre>
                            <div class="gh-log-do"><CopyButton text={() => log()!.text ?? ""} label="Copy log" /><Show when={c().url}><button class="link-btn" onClick={() => void openExternal(c().url!)}>Whole log on GitHub</button></Show></div>
                        </Show>
                    </Show>
                </div>
            </Show>
        </div>
    );
}
