// A project's ⋯ in the sidebar's heading: its pull requests and issues (the GitHub page). Its own small chunk,
// loaded a moment after the window (Sidebar.tsx), so the window's startup code doesn't carry it.

import { createSignal, Show } from "solid-js";
import { CircleDot, GitPullRequest, MoreHorizontal } from "lucide-solid";
import { Menu } from "../ui/Menu";
import { linkedMachine } from "../../state/app";
import { setGithubPage } from "../../state/ui";

/**
 * `machine`: the other machine the project is on, and `sessions` its sessions' ids. The page reaches that machine
 * over the connection of one of them open in this window; with none open there's no way to it, and no menu.
 */
export default function ProjectMenu(p: { name: string; cwd: string; machine?: string; sessions?: readonly string[] }) {
    const [open, setOpen] = createSignal(false);
    let anchor: HTMLButtonElement | undefined;
    const via = () => (p.machine === undefined ? undefined : p.sessions?.find((id) => linkedMachine(id)));
    const pick = (kind: "pr" | "issue") => {
        setOpen(false);
        const sessionId = via();
        setGithubPage({ kind, cwd: p.cwd, ...(sessionId ? { sessionId } : {}) });
    };
    return (
        <Show when={p.machine === undefined || via()}>
            <button ref={anchor} class="icon-btn icon-btn-sm sgroup-add sgroup-menu" title={`More for ${p.name}`} aria-label={`More for ${p.name}`} aria-haspopup="menu" aria-expanded={open()} onClick={() => setOpen(!open())}>
                <MoreHorizontal size={14} />
            </button>
            <Menu label={`More for ${p.name}`} open={open()} anchor={() => anchor} onClose={() => setOpen(false)} align="end" offset={4} width={190} class="menu">
                <button role="menuitem" class="menu-item" onClick={() => pick("pr")}>
                    <GitPullRequest size={14} />
                    <span class="menu-item-name">Pull requests</span>
                </button>
                <button role="menuitem" class="menu-item" onClick={() => pick("issue")}>
                    <CircleDot size={14} />
                    <span class="menu-item-name">Issues</span>
                </button>
            </Menu>
        </Show>
    );
}
