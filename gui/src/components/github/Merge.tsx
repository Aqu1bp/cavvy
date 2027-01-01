// The card that says whether a pull request can merge, what's in the way with what to do about each, and merges it.
import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { Check, CircleCheck, CircleDashed, CircleX, Clock, GitMerge, MessageSquare, TriangleAlert } from "lucide-solid";
import type { GhAction, GhMergeMethod, GhPull } from "@shared/protocol";
import { mergeAsk, mergeFacts, METHODS, type Job } from "../../lib/github";
import { deletesBranch, mergeWith, setDeletesBranch, type Place } from "../../state/github";
import { Spinner } from "../ui/bits";
import { Caret, CheckRing, Drop, Item, When } from "./bits";

function Line(p: { icon: JSX.Element; children: JSX.Element; go?: () => void; end?: JSX.Element }) {
    return <div class="gh-merge-line"><span class="gh-merge-icon">{p.icon}</span><Show when={p.go} fallback={<span class="gh-merge-text">{p.children}</span>}><button class="gh-merge-text" onClick={() => p.go!()}>{p.children}</button></Show>{p.end}</div>;
}

export function MergeCard(p: { place: Place; pull: GhPull; onTab: (tab: "files" | "checks") => void; onJob: (job: Job) => void }) {
    const v = () => p.pull;
    const m = () => v().merge;
    const about = () => v().about;
    const [method, setMethod] = createSignal<GhMergeMethod>();
    const f = createMemo(() => mergeFacts(v(), method()));
    /** What was asked for, until it's confirmed: a merge can't be taken back. */
    const [asking, setAsking] = createSignal<{ admin?: true; head: string; base: string; method: GhMergeMethod; deleteBranch: boolean }>();
    /** As it stands when asked about: what's read meanwhile doesn't change what a yes is to. */
    const ask = (admin?: true) => setAsking({ ...(admin ? { admin } : {}), head: v().headOid, base: v().base, method: f().how, deleteBranch: f().canDelete && !f().later && deletesBranch() });
    const [busy, setBusy] = createSignal<string>();
    const run = async (what: string, action: GhAction, done?: string) => {
        setBusy(what);
        await mergeWith(p.place, v(), action, done);
        setBusy(undefined);
        setAsking(undefined);
    };
    const merge = () => run("merge", { do: "merge", ...asking()! });
    return (
        <section class="gh-merge" data-tone={f().tone} aria-label="Merge">
            <header><GitMerge size={16} /><h3>{f().title}</h3><Show when={!f().live && v().endedAt}><span class="gh-dim"><Show when={v().endedBy}>{v().endedBy} · </Show><When at={v().endedAt!} /></span></Show></header>
            <Show when={f().live}>
                <div class="gh-merge-lines">
                    <Show when={f().checks} fallback={<Show when={!m().missing}><Line icon={<CircleDashed size={15} class="gh-faint" />}><span class="gh-dim">No checks</span></Line></Show>}>
                        <Line icon={<CheckRing counts={v().checks} />} go={() => p.onTab("checks")} end={<Show when={v().checks!.failed}><button class="link-btn" onClick={() => p.onJob("checks")}>Fix</button></Show>}>{f().checks}</Line>
                    </Show>
                    <Show when={f().missing}><Line icon={<Clock size={15} class="gh-faint" />}><span title={m().missing?.join("\n")}>{f().missing}</span></Line></Show>
                    <Show when={f().against}><Line icon={<CircleX size={15} class="gh-bad" />}>{f().against}</Line></Show>
                    <Show when={f().approved}><Line icon={<CircleCheck size={15} class="gh-good" />}>{f().approved}</Line></Show>
                    <Show when={f().waiting}><Line icon={<Clock size={15} class="gh-faint" />}>{f().waiting}</Line></Show>
                    <Show when={f().threads}><Line icon={<MessageSquare size={15} class="gh-faint" />} go={() => p.onTab("files")} end={<button class="link-btn" onClick={() => p.onJob("comments")}>Address</button>}>{f().threads}</Line></Show>
                    <Show when={f().base === "conflicts"} fallback={
                        <Show when={f().base === "behind"} fallback={<Show when={f().base === "clear"}><Line icon={<CircleCheck size={15} class="gh-good" />}>No conflicts with <span class="mono">{v().base}</span></Line></Show>}>
                            <Line icon={<TriangleAlert size={15} class="gh-warn" />} end={<button class="link-btn" disabled={Boolean(busy())} onClick={() => void run("update", { do: "update-branch", head: v().headOid, base: v().base }, "Branch updated")}>{busy() === "update" ? "Updating…" : "Update"}</button>}>Behind <span class="mono">{v().base}</span></Line>
                        </Show>
                    }><Line icon={<TriangleAlert size={15} class="gh-warn" />} end={<button class="link-btn" onClick={() => p.onJob("conflicts")}>Resolve</button>}>Conflicts with <span class="mono">{v().base}</span></Line></Show>
                </div>
            </Show>
            <Show when={f().live && (about().canWrite || v().mine)}>
                <div class="gh-merge-do">
                    <Show when={!asking()} fallback={
                        <>
                            <p class="gh-merge-ask">{mergeAsk(asking()!, m().queue)}</p>
                            <div class="gh-merge-row"><button class="btn" disabled={Boolean(busy())} onClick={() => setAsking(undefined)}>Cancel</button><button class="btn btn-primary grow" ref={(el) => requestAnimationFrame(() => el.focus())} disabled={Boolean(busy())} onClick={() => void merge()}><Show when={busy()}><Spinner size={12} /></Show>{m().queue ? "Add" : "Merge"}</button></div>
                        </>
                    }>
                        <Show when={v().state !== "draft"} fallback={<button class="btn grow" disabled={Boolean(busy())} onClick={() => void run("ready", { do: "ready", ready: true })}><Show when={busy()}><Spinner size={12} /></Show>Ready for review</button>}>
                            <Show when={about().canWrite}>
                                <Show when={!m().auto} fallback={<div class="gh-merge-row"><span class="gh-dim grow">{METHODS[m().auto!.method].does}, by {m().auto!.by}</span><button class="btn btn-sm" disabled={Boolean(busy())} onClick={() => void run("auto", { do: "auto-merge", head: v().headOid, base: v().base })}>Turn off</button></div>}>
                                    <div class="gh-split">
                                        <Show when={!f().ready && m().canAuto} fallback={<button class="btn grow" classList={{ "btn-primary": !f().held }} disabled={!f().ready || Boolean(busy())} onClick={() => ask()}>{m().queue ? "Merge when ready" : METHODS[f().how].does}</button>}>
                                            <button class="btn grow" classList={{ "btn-primary": !f().held }} disabled={Boolean(busy())} onClick={() => void run("auto", { do: "auto-merge", method: f().how, head: v().headOid, base: v().base }, "Merges once it's ready")}><Show when={busy()}><Spinner size={12} /></Show>Merge when ready</button>
                                        </Show>
                                        <Drop label="How to merge" class={`btn ${f().held ? "" : "btn-primary "}gh-split-more`} trigger={<Caret />} width={250}>
                                            {(close) => (
                                                <>
                                                    <Show when={!m().queue}><div class="menu-label">How to merge</div><For each={about().methods}>{(x) => <button class="menu-item" role="menuitemradio" aria-checked={f().how === x} onClick={() => (setMethod(x), close())}><span class="menu-check"><Show when={f().how === x}><Check size={14} /></Show></span><span class="menu-item-name">{METHODS[x].name}</span></button>}</For></Show>
                                                    <Show when={f().ready && m().canAuto}><Item onPick={() => (close(), void run("auto", { do: "auto-merge", method: f().how, head: v().headOid, base: v().base }, "Merges once it's ready"))}>Merge when ready</Item></Show>
                                                    <Show when={f().past}><div class="menu-sep" /><Item danger onPick={() => (close(), ask(true))}>Merge past the requirements…</Item></Show>
                                                </>
                                            )}
                                        </Drop>
                                    </div>
                                    <Show when={f().canDelete && !f().later}><label class="check"><input type="checkbox" checked={deletesBranch()} onChange={(e) => setDeletesBranch(e.currentTarget.checked)} /><span class="check-box"><Check size={11} /></span><span class="check-label">Delete branch after</span></label></Show>
                                </Show>
                            </Show>
                        </Show>
                    </Show>
                </div>
            </Show>
        </section>
    );
}
