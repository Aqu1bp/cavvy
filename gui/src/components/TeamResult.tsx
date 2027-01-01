// Finished orchestrated work, at the end of its lead's chat: that it passed its check, what's left for the user,
// and what to do with it.

import "../styles/team.css";
import { For, Show } from "solid-js";
import { CircleCheck, GitPullRequest } from "lucide-solid";
import type { WorkView } from "@shared/protocol";
import type { SessionHandle } from "../state/app";
import { openReview } from "../state/actions";
import { createPullRequest, showTeam } from "../state/team";
import { doneOf } from "../lib/orchestrate";
import { plural, turnDuration } from "../lib/format";

export default function TeamResult(p: { handle: SessionHandle; v: WorkView }) {
    /** Whole minutes, once there are any. */
    const took = () => {
        const ms = (p.v.endedAt ?? p.v.since) - p.v.since;
        return turnDuration(ms < 60_000 ? ms : Math.floor(ms / 60_000) * 60_000).replace(/ 0s$/, "");
    };
    return (
        <section class="team-result card-surface" aria-label="How it ended">
            <header class="team-result-head">
                <CircleCheck size={17} />
                <h2>Done and checked</h2>
                <span class="grow" />
                <button type="button" class="team-result-meta num" title="Show the team" onClick={showTeam}>{plural(doneOf(p.v), "task")} · {took()}</button>
            </header>
            <Show when={p.v.left.length}>
                <div class="team-left">
                    <h3>Left for you</h3>
                    <ul class="selectable"><For each={p.v.left}>{(l) => <li>{l}</li>}</For></ul>
                </div>
            </Show>
            <footer class="team-result-foot">
                <Show when={p.v.pr} fallback={<button class="btn btn-primary" disabled={p.handle.view.state.busy} onClick={() => void createPullRequest(p.handle.id)}><GitPullRequest size={14} /> Create pull request</button>}>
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
