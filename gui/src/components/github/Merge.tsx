// The card that says whether a pull request can merge, what's in the way with what to do about each, and merges it.
import { createSignal, For, Show, type JSX } from "solid-js";
import { Check, CircleCheck, CircleDashed, CircleX, Clock, GitMerge, MessageSquare, TriangleAlert } from "lucide-solid";
import type { GhMergeMethod, GhPull } from "@shared/protocol";
import { checksTotal, checkWords, type Job } from "../../lib/github";
import { plural } from "../../lib/format";
import { toast } from "../../state/app";
import { act, deletesBranch, setDeletesBranch, type Place } from "../../state/github";
import { Spinner } from "../ui/bits";
import { Caret, CheckRing, Drop, Item, When } from "./bits";

export const METHODS: Record<GhMergeMethod, { does: string; name: string }> = {
    squash: { does: "Squash and merge", name: "Squash into one commit" },
    merge: { does: "Merge", name: "Merge commit" },
    rebase: { does: "Rebase and merge", name: "Rebase onto the base" },
};
const list = (names: string[]) => (names.length > 2 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(" and "));

function Line(p: { icon: JSX.Element; children: JSX.Element; go?: () => void; end?: JSX.Element }) {
    return <div class="gh-merge-line"><span class="gh-merge-icon">{p.icon}</span><Show when={p.go} fallback={<span class="gh-merge-text">{p.children}</span>}><button class="gh-merge-text" onClick={() => p.go!()}>{p.children}</button></Show>{p.end}</div>;
}

export function MergeCard(p: { place: Place; pull: GhPull; onTab: (tab: "files" | "checks") => void; onJob: (job: Job) => void }) {
    const v = () => p.pull;
    const m = () => v().merge;
    const about = () => v().about;
    const [method, setMethod] = createSignal<GhMergeMethod>();
    const how = () => (method() && about().methods.includes(method()!) ? method()! : about().method);
    /** What was asked for, until it's confirmed: a merge can't be taken back. */
    const [asking, setAsking] = createSignal<{ admin?: true; head: string; base: string; method: GhMergeMethod; deleteBranch: boolean }>();
    /** As it stands when asked about: what's read meanwhile doesn't change what a yes is to. */
    const ask = (admin?: true) => setAsking({ ...(admin ? { admin } : {}), head: v().headOid, base: v().base, method: how(), deleteBranch: canDelete() && !later() && deletesBranch() });
    const [busy, setBusy] = createSignal<string>();
    const run = async (what: string, action: Parameters<typeof act>[2], done?: string) => {
        setBusy(what);
        try {
            const r = await act(p.place, v().number, action);
            if (r.queued) toast("Added to the merge queue", "success");
            else if (r.merged) toast(r.moved?.length ? `Merged. ${r.moved.map((n) => `#${n}`).join(", ")} moved to ${v().base}` : `Merged #${v().number}`, "success");
            else if (done) toast(done, "success");
        } catch {
            // Said already.
        } finally {
            setBusy(undefined);
            setAsking(undefined);
        }
    };
    const merge = () => run("merge", { do: "merge", ...asking()! });
    /** Merged by GitHub later: the branch can't be deleted from here then. */
    const later = () => Boolean(m().queue) || (!ready() && Boolean(m().canAuto));
    const canDelete = () => !v().fork && about().canWrite && !about().deletesBranch;
    const live = () => v().state === "open" || v().state === "draft";
    const open = () => v().threads.filter((t) => !t.resolved).length;
    const by = (state: string) => v().reviewers.filter((r) => r.state === state && !r.asked).map((r) => r.login);
    /** One asked again still stands against it until they answer. */
    const against = () => v().reviewers.filter((r) => r.state === "changes").map((r) => r.login);
    const waiting = () => v().reviewers.filter((r) => r.asked).map((r) => r.login);
    const ready = () => m().status === "ready";
    /** GitHub lets it in, though a check that isn't required failed. */
    const failing = () => (v().checks?.failed ?? 0) > 0;
    /** It could be merged, and something says not to. */
    const held = () => failing() || against().length > 0;
    const tone = () => (v().state === "merged" ? "merged" : v().state === "closed" ? "closed" : v().state === "draft" ? "draft" : m().status === "conflicts" || held() ? "stopped" : ready() || m().status === "queued" ? "ready" : "waiting");
    const title = () => {
        if (v().state === "merged") return "Merged";
        if (v().state === "closed") return "Closed";
        if (v().state === "draft") return "Still a draft";
        if (m().status === "queued") return "In the merge queue";
        if (m().auto) return "Merges when ready";
        if (ready() && failing()) return "Checks failed";
        if (ready() && held()) return "Changes requested";
        return { ready: "Ready to merge", blocked: "Not ready to merge", conflicts: "Has conflicts", behind: "Behind its base", draft: "Still a draft", checking: "Checking…", queued: "" }[m().status];
    };
    return (
        <section class="gh-merge" data-tone={tone()} aria-label="Merge">
            <header><GitMerge size={16} /><h3>{title()}</h3><Show when={!live() && v().endedAt}><span class="gh-dim"><Show when={v().endedBy}>{v().endedBy} · </Show><When at={v().endedAt!} /></span></Show></header>
            <Show when={live()}>
                <div class="gh-merge-lines">
                    <Show when={v().checks && checksTotal(v().checks!)} fallback={<Show when={!m().missing}><Line icon={<CircleDashed size={15} class="gh-faint" />}><span class="gh-dim">No checks</span></Line></Show>}>
                        <Line icon={<CheckRing counts={v().checks} />} go={() => p.onTab("checks")} end={<Show when={v().checks!.failed}><button class="link-btn" onClick={() => p.onJob("checks")}>Fix</button></Show>}>{checkWords(v().checks!)}</Line>
                    </Show>
                    <Show when={m().missing}>{(names) => <Line icon={<Clock size={15} class="gh-faint" />}><span title={names().join("\n")}>Waiting for {names().length > 3 ? `${names().length} required checks` : names().join(", ")}</span></Line>}</Show>
                    <Show when={against().length}><Line icon={<CircleX size={15} class="gh-bad" />}>{list(against())} asked for changes</Line></Show>
                    <Show when={by("approved").length}><Line icon={<CircleCheck size={15} class="gh-good" />}>Approved by {list(by("approved"))}</Line></Show>
                    <Show when={waiting().length || (!against().length && v().decision === "required")}><Line icon={<Clock size={15} class="gh-faint" />}>{waiting().length ? `Waiting for ${list(waiting())}` : "Needs a review"}</Line></Show>
                    <Show when={open()}><Line icon={<MessageSquare size={15} class="gh-faint" />} go={() => p.onTab("files")} end={<button class="link-btn" onClick={() => p.onJob("comments")}>Address</button>}>{plural(open(), "open thread")}</Line></Show>
                    <Show when={m().status === "conflicts"} fallback={
                        <Show when={m().canUpdate} fallback={<Show when={ready()}><Line icon={<CircleCheck size={15} class="gh-good" />}>No conflicts with <span class="mono">{v().base}</span></Line></Show>}>
                            <Line icon={<TriangleAlert size={15} class="gh-warn" />} end={<button class="link-btn" disabled={Boolean(busy())} onClick={() => void run("update", { do: "update-branch", head: v().headOid, base: v().base }, "Branch updated")}>{busy() === "update" ? "Updating…" : "Update"}</button>}>Behind <span class="mono">{v().base}</span></Line>
                        </Show>
                    }><Line icon={<TriangleAlert size={15} class="gh-warn" />} end={<button class="link-btn" onClick={() => p.onJob("conflicts")}>Resolve</button>}>Conflicts with <span class="mono">{v().base}</span></Line></Show>
                </div>
            </Show>
            <Show when={live() && (about().canWrite || v().mine)}>
                <div class="gh-merge-do">
                    <Show when={!asking()} fallback={
                        <>
                            <p class="gh-merge-ask">{asking()?.admin ? "Merge past the requirements?" : m().queue ? `Add to ${asking()?.base}'s merge queue?` : `${METHODS[asking()?.method ?? how()].does} into ${asking()?.base}?`}</p>
                            <div class="gh-merge-row"><button class="btn" disabled={Boolean(busy())} onClick={() => setAsking(undefined)}>Cancel</button><button class="btn btn-primary grow" ref={(el) => requestAnimationFrame(() => el.focus())} disabled={Boolean(busy())} onClick={() => void merge()}><Show when={busy()}><Spinner size={12} /></Show>{m().queue ? "Add" : "Merge"}</button></div>
                        </>
                    }>
                        <Show when={v().state !== "draft"} fallback={<button class="btn grow" disabled={Boolean(busy())} onClick={() => void run("ready", { do: "ready", ready: true })}><Show when={busy()}><Spinner size={12} /></Show>Ready for review</button>}>
                            <Show when={about().canWrite}>
                                <Show when={!m().auto} fallback={<div class="gh-merge-row"><span class="gh-dim grow">{METHODS[m().auto!.method].does}, by {m().auto!.by}</span><button class="btn btn-sm" disabled={Boolean(busy())} onClick={() => void run("auto", { do: "auto-merge", head: v().headOid, base: v().base })}>Turn off</button></div>}>
                                    <div class="gh-split">
                                        <Show when={!ready() && m().canAuto} fallback={<button class="btn grow" classList={{ "btn-primary": !held() }} disabled={!ready() || Boolean(busy())} onClick={() => ask()}>{m().queue ? "Merge when ready" : METHODS[how()].does}</button>}>
                                            <button class="btn grow" classList={{ "btn-primary": !held() }} disabled={Boolean(busy())} onClick={() => void run("auto", { do: "auto-merge", method: how(), head: v().headOid, base: v().base }, "Merges once it's ready")}><Show when={busy()}><Spinner size={12} /></Show>Merge when ready</button>
                                        </Show>
                                        <Drop label="How to merge" class={`btn ${held() ? "" : "btn-primary "}gh-split-more`} trigger={<Caret />} width={250}>
                                            {(close) => (
                                                <>
                                                    <Show when={!m().queue}><div class="menu-label">How to merge</div><For each={about().methods}>{(x) => <button class="menu-item" role="menuitemradio" aria-checked={how() === x} onClick={() => (setMethod(x), close())}><span class="menu-check"><Show when={how() === x}><Check size={14} /></Show></span><span class="menu-item-name">{METHODS[x].name}</span></button>}</For></Show>
                                                    <Show when={ready() && m().canAuto}><Item onPick={() => (close(), void run("auto", { do: "auto-merge", method: how(), head: v().headOid, base: v().base }, "Merges once it's ready"))}>Merge when ready</Item></Show>
                                                    <Show when={m().admin && !ready() && m().status !== "conflicts"}><div class="menu-sep" /><Item danger onPick={() => (close(), ask(true))}>Merge past the requirements…</Item></Show>
                                                </>
                                            )}
                                        </Drop>
                                    </div>
                                    <Show when={canDelete() && !later()}><label class="check"><input type="checkbox" checked={deletesBranch()} onChange={(e) => setDeletesBranch(e.currentTarget.checked)} /><span class="check-box"><Check size={11} /></span><span class="check-label">Delete branch after</span></label></Show>
                                </Show>
                            </Show>
                        </Show>
                    </Show>
                </div>
            </Show>
        </section>
    );
}
