// Orchestrated work, as a tray on the lead's message box, where the Steps tray sits: how far it is, and what's going on.
// It opens the Team tab. In one of its agents' chats the same line, leading back to the lead.

import { createEffect, on, Show } from "solid-js";
import { ArrowLeft, Pause, PanelRight, Play } from "lucide-solid";
import type { SessionState, WorkMemberView, WorkView } from "@shared/protocol";
import { machineOf } from "../state/app";
import { controlTeam, offerTeam, openAgent, showTeam } from "../state/team";
import { counted, doneOf, teamLine } from "../lib/orchestrate";
import { machineLabel } from "../lib/team-names";
import { Spinner } from "./ui/bits";

const R = 6.5;
const C = 2 * Math.PI * R;

function Lead(p: { id: string; v: WorkView }) {
    const line = () => teamLine(p.v);
    const all = () => counted(p.v).length;
    // The plan just arrived: the tab opens beside the conversation, once.
    createEffect(on(all, (n, was) => was === 0 && n > 0 && offerTeam(), { defer: true }));
    return (
        <div class="tray tray-team" data-tone={line().tone}>
            <button class="tray-main" title="Show the team" onClick={showTeam}>
                <Show when={all()} fallback={<Spinner size={14} class="crow-icon" />}>
                    <span class="ring" style={{ width: "calc(16 * var(--sp))", height: "calc(16 * var(--sp))" }} aria-hidden="true">
                        <svg width="16" height="16" viewBox="0 0 16 16">
                            <circle cx="8" cy="8" r={R} fill="none" stroke-width="1.5" class="ring-track" />
                            <circle cx="8" cy="8" r={R} fill="none" stroke-width="1.5" stroke-linecap="round" stroke-dasharray={`${(doneOf(p.v) / Math.max(1, all())) * C} ${C}`} transform="rotate(-90 8 8)" class="ring-value" />
                        </svg>
                    </span>
                    <span class="tray-count num">{doneOf(p.v)} of {all()}</span>
                </Show>
                <span class="tray-text">{line().text}</span>
            </button>
            <Show when={p.v.state === "working"}>
                <button class="icon-btn icon-btn-sm" title="Pause the team" aria-label="Pause the team" onClick={() => void controlTeam(p.id, "pause")}><Pause size={13} /></button>
            </Show>
            <Show when={p.v.state === "paused" || p.v.held}>
                <button class="btn btn-sm" onClick={() => void controlTeam(p.id, "resume")}><Play size={12} /> Resume</button>
            </Show>
            <button class="icon-btn icon-btn-sm" title="Show the team" aria-label="Show the team" onClick={showTeam}><PanelRight size={13} /></button>
        </div>
    );
}

function Member(p: { id: string; v: WorkMemberView }) {
    return (
        <div class="tray tray-team" data-tone={p.v.held ? "amber" : undefined}>
            <button class="tray-main" title={`Back to ${p.v.lead.title}`} onClick={() => openAgent(p.v.lead.id, p.id)}>
                <ArrowLeft size={14} class="crow-icon" />
                <span class="tray-text">
                    <Show when={p.v.held} fallback={<>{p.v.done ? (p.v.role === "checker" ? "Checked a task of" : "Finished its task for") : p.v.role === "checker" ? "Checks a task of" : "Works on"} <b>{p.v.lead.title}</b></>}>Stopped by you. Write to it to go on</Show>
                </span>
            </button>
            <span class="tray-where">{machineLabel(p.v.machine ?? machineOf(p.id) ?? "")}</span>
        </div>
    );
}

export default function TeamTray(p: { state: SessionState }) {
    const w = () => p.state.orchestrate;
    return (
        <Show when={w()}>
            {(v) => <Show when={v().role === "lead"} fallback={<Member id={p.state.id} v={v() as WorkMemberView} />}><Lead id={p.state.id} v={v() as WorkView} /></Show>}
        </Show>
    );
}
