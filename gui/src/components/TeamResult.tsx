// How orchestrated work ended, at the end of its lead's chat: whether it passed its check, what's left for the user,
// and what to do with it.

import "../styles/team.css";
import { For, Show } from "solid-js";
import { CircleAlert, CircleCheck, GitPullRequest } from "lucide-solid";
import type { WorkView } from "@shared/protocol";
import type { SessionHandle } from "../state/app";
import { openReview } from "../state/actions";
import { createPullRequest, showTeam } from "../state/team";
import { counted, doneOf } from "../lib/orchestrate";
import { plural, turnDuration } from "../lib/format";

export default function TeamResult(p: { handle: SessionHandle; v: WorkView }) {
    const ok = () => p.v.state === "done";
    /** Whole minutes, once there are any. */
    const took = () => {
        const ms = (p.v.endedAt ?? p.v.since) - p.v.since;
        return turnDuration(ms < 60_000 ? ms : Math.floor(ms / 60_000) * 60_000).replace(/ 0s$/, "");
    };
    return (
        <section class="team-result card-surface" data-state={p.v.state} aria-label="How it ended">
            <header class="team-result-head">
                <Show when={ok()} fallback={<CircleAlert size={17} />}><CircleCheck size={17} /></Show>
                <h2>{ok() ? "Done and checked" : "Finished with problems"}</h2>
                <span class="grow" />
                <button type="button" class="team-result-meta num" title="Show the team" onClick={showTeam}>{ok() ? plural(doneOf(p.v), "task") : `${doneOf(p.v)} of ${counted(p.v).length} tasks`} · {took()}</button>
            </header>
            <Show when={!ok() && p.v.note}><p class="team-result-note selectable">{p.v.note}</p></Show>
            <Show when={p.v.left.length}>
                <div class="team-left">
                    <h3>Left for you</h3>
                    <ul class="selectable"><For each={p.v.left}>{(l) => <li>{l}</li>}</For></ul>
                </div>
            </Show>
            <footer class="team-result-foot">
                <Show when={p.v.pr} fallback={<button class={ok() ? "btn btn-primary" : "btn"} disabled={p.handle.view.state.busy} onClick={() => void createPullRequest(p.handle.id)}><GitPullRequest size={14} /> Create pull request</button>}>
                    {(url) => <a class="btn" href={url()} target="_blank" rel="noreferrer"><GitPullRequest size={14} /> Pull request #{url().match(/\d+$/)?.[0]}</a>}
                </Show>
                <button class="btn" onClick={() => openReview(undefined, "branch")}>
                    Review changes
                    <span class="stat"><span class="stat-add">+{(p.v.added ?? 0).toLocaleString()}</span> <span class="stat-del">−{(p.v.removed ?? 0).toLocaleString()}</span></span>
                </button>
            </footer>
        </section>
    );
}
