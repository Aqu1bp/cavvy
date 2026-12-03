// A project's ⋯ in the sidebar's heading: its pull requests and issues (the GitHub page). Its own small chunk,
// loaded a moment after the window (Sidebar.tsx), so the window's startup code doesn't carry it.

import { createSignal } from "solid-js";
import { CircleDot, GitPullRequest, MoreHorizontal } from "lucide-solid";
import { Menu } from "../ui/Menu";
import { setGithubPage } from "../../state/ui";

export default function ProjectMenu(p: { name: string; cwd: string; /** One of its sessions, when the project is on another machine: the page is routed as that session is. */ sessionId?: string }) {
    const [open, setOpen] = createSignal(false);
    let anchor: HTMLButtonElement | undefined;
    const pick = (kind: "pr" | "issue") => {
        setOpen(false);
        setGithubPage({ kind, cwd: p.cwd, ...(p.sessionId ? { sessionId: p.sessionId } : {}) });
    };
    return (
        <>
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
        </>
    );
}
