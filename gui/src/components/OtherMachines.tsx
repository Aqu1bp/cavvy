// The desktop sidebar shows machines that need attention. The phone has
// its own machine rows and never needs to wait for a sidebar to mount.
import { For } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { render } from "solid-js/web";
import { Server } from "lucide-solid";
import type { MachineOverview } from "@shared/protocol";
import { switchMachine } from "../lib/machines";
import { machine } from "../lib/platform";
import { watchMachines } from "../state/other-machines";
import { freeRail } from "../state/ui";

const NOTES: Partial<Record<MachineOverview["state"], string>> = { unreachable: "Can't reach it", stopped: "Stopped", "needs-you": "Open to connect", disconnected: "Disconnected" };
/** The servers that can't be reached as they are, and why. */
const [trouble, setTrouble] = createStore<{ list: { name: string; note: string; tone?: string }[] }>({ list: [] });
/** Can't be reached: red; waiting on something the user does: amber. */
const TONES: Partial<Record<MachineOverview["state"], string>> = { unreachable: "red", "needs-you": "amber", disconnected: "amber" };

function update(servers: Iterable<MachineOverview>) {
    setTrouble("list", reconcile([...servers].flatMap((m) => (m.name !== machine && NOTES[m.state] ? [{ name: m.name, note: NOTES[m.state]!, tone: TONES[m.state] }] : [])), { key: "name" }));
}

function Trouble() {
    return (
        <For each={trouble.list}>
            {(m) => (
                <button class="server-row" title={`Go to ${m.name}`} onClick={() => switchMachine(m.name)}>
                    <Server size={14} class="server-row-icon" />
                    <span class="server-row-name">{m.name}</span>
                    <span class="server-row-word" data-tone={m.tone}>{m.note}</span>
                </button>
            )}
        </For>
    );
}

let host: HTMLElement | undefined;
let seenRail: MutationObserver | undefined;

/** Puts the servers in trouble above the sidebar's foot, and back there when the sidebar is built again (hidden and shown). */
function attach(tries = 0) {
    const rail = document.querySelector(".win-rail");
    if (!rail) {
        // The window isn't drawn yet (it's still connecting): looked for again, a few times.
        if (tries < 40) setTimeout(() => attach(tries + 1), 250);
        return;
    }
    if (!host) {
        host = document.createElement("div");
        host.className = "server-rows";
        host.setAttribute("role", "group");
        host.setAttribute("aria-label", "Servers");
        render(() => <Trouble />, host);
    }
    const place = () => {
        const foot = rail.querySelector(".sidebar .sidebar-foot");
        if (foot && host!.nextElementSibling !== foot) foot.before(host!);
    };
    place();
    // Only the rail's own children: told when the sidebar comes and goes, not on what changes inside it.
    seenRail ??= new MutationObserver(place);
    seenRail.disconnect();
    seenRail.observe(rail, { childList: true });
}

export function watchOthers(hereName: string) {
    watchMachines(hereName, { update, attach, joined: freeRail });
}
