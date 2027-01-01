// Home, for a prompt that goes to a team: the machines its agents run on, and the question asked when the mode picked
// would stop them at every step.

import "../styles/team.css";
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { Check, ChevronDown, Server } from "lucide-solid";
import type { WorkPlace } from "@shared/protocol";
import { app, rpcFor } from "../state/app";
import { askAuto } from "../state/orchestrate";
import { placeOn, placesListed, togglePlace } from "../state/team";
import { requestComposerFocus } from "../state/ui";
import { plural } from "../lib/format";
import { machineLabel } from "../lib/team-names";
import { Menu } from "./ui/Menu";
import { ConfirmDialog } from "./ui/ConfirmDialog";

const what = (p: WorkPlace) => p.problem ?? `${p.cores} cores · ${p.memoryGb} GB`;

export function TeamRow() {
    const [places] = createResource(() => app.conn === "open" && app.homeCwd, (cwd) => rpcFor(undefined).call("orchestrate.places", { cwd }).then(placesListed).catch((): readonly WorkPlace[] => []));
    const [open, setOpen] = createSignal(false);
    let anchor: HTMLButtonElement | undefined;
    const on = createMemo(() => (places() ?? []).filter(placeOn));
    const most = () => on().reduce((n, p) => n + p.most, 0);
    const said = () => {
        const servers = on().filter((p) => p.name).map((p) => p.name);
        const mine = on().some((p) => !p.name) ? [machineLabel("")] : [];
        return servers.length > 2 ? [...mine, plural(servers.length, "server")].join(" and ") : [...mine, ...servers].join(", ");
    };
    return (
        // Nothing to choose with this machine alone.
        <Show when={(places()?.length ?? 0) > 1}><div class="home-row">
            <span class="home-label">Agents run on</span>
            <button ref={anchor} class="select home-select" aria-label="Choose the machines agents run on" aria-haspopup="menu" aria-expanded={open()} onClick={() => setOpen(!open())}>
                <Server size={14} />
                <span class="select-value">{said() || machineLabel("")}</span>
                <ChevronDown size={13} class="select-caret" />
            </button>
            <Menu label="Machines agents run on" open={open()} anchor={() => anchor} onClose={() => (setOpen(false), requestComposerFocus())} width={340} align="end" class="home-menu">
                <div class="home-menu-body">
                    <div class="home-menu-part">
                        <For each={places()}>{(p) => (
                            <button type="button" role="menuitemcheckbox" class="menu-item team-place" aria-checked={placeOn(p)} disabled={Boolean(p.problem) || (placeOn(p) && on().length === 1)} onClick={() => togglePlace(p.name)}>
                                <span class="menu-check"><Show when={placeOn(p)}><Check size={14} /></Show></span>
                                <span class="menu-item-name">{machineLabel(p.name)}</span>
                                <span class="menu-item-note menu-where" classList={{ problem: Boolean(p.problem) }}>{what(p)}</span>
                            </button>
                        )}</For>
                    </div>
                    <div class="home-menu-part team-most">Up to <span class="num">{most()}</span> agents at once</div>
                </div>
            </Menu>
        </div></Show>
    );
}

export function AskAuto() {
    return (
        <Show when={askAuto()}>
            {(a) => (
                <ConfirmDialog open title="Let agents work without asking you?" tone="primary" confirmLabel="Use Auto" onClose={() => a().answer(false)} onConfirm={() => a().answer(true)}>
                    A reviewer model approves routine steps and turns down risky ones.
                </ConfirmDialog>
            )}
        </Show>
    );
}
