import "../styles/workspace-menu.css";
import { createSignal, Show } from "solid-js";
import { Copy, FolderGit2, FolderOpen, GitBranch, Maximize2, Minimize2, Plug, SquarePen } from "lucide-solid";
import { app, machineFor, revealsIn } from "../state/app";
import { homeFolderOf } from "../state/handles";
import { reportError, toast } from "../state/toasts";
import type { SessionHandle } from "../state/app";
import { panelFull, setPanelFull, setMcpOpen } from "../state/ui";
import { newSession } from "../state/actions";
import { copyText, revealPath } from "../lib/platform";
import { tildify } from "@words/format";
import { workingBranch } from "../lib/working-in";
import { Menu } from "./ui/Menu";

/** The folder the session works in: its actions, from the tab bar (the path on hover). */
export default function PanelActions(p: { handle?: SessionHandle }) {
    const expand = () => panelFull() ? "Exit full screen" : "Full screen";
    let btn: HTMLButtonElement | undefined;
    const [menu, setMenu] = createSignal(false);
    return (
        <>
            <Show when={p.handle}>
                {(handle) => <>
                    <button ref={btn} class="rail-tab" data-state={menu() ? "open" : undefined} aria-label="Workspace actions" aria-haspopup="menu" aria-expanded={menu()} data-tip="Workspace" onClick={() => setMenu(!menu())}>
                        <FolderGit2 size={16} />
                    </button>
                    <WorkspaceMenu handle={handle()} anchor={() => btn} open={menu()} onClose={() => setMenu(false)} />
                </>}
            </Show>
            <button class="rail-tab" aria-pressed={panelFull()} aria-label={expand()} data-tip={expand()} onClick={() => setPanelFull(!panelFull())}>
                <Show when={panelFull()} fallback={<Maximize2 size={15} />}><Minimize2 size={15} /></Show>
            </button>
        </>
    );
}

function WorkspaceMenu(p: { open: boolean; handle: SessionHandle; anchor: () => HTMLElement | undefined; onClose: () => void }) {
    const st = () => p.handle.view.state;
    const close = p.onClose;
    return (
        <Menu label="Workspace actions" open={p.open} anchor={p.anchor} onClose={close} placement="bottom" align="end" width={280}>
            <div class="ws-head" title={tildify(st().cwd, app.hello?.homeDir)}>
                <span class="ws-name truncate">{st().projectName}</span>
                <Show when={st().branch}>
                    <span class="ws-chip" title="Git branch">
                        <GitBranch size={12} />
                        <span class="mono truncate">{st().branch}</span>
                    </span>
                </Show>
                <Show when={st().workingIn}>
                    {(w) => (
                        <span class="ws-chip" title={`The agent works in the worktree ${tildify(w().path, app.hello?.homeDir)}`}>
                            <FolderGit2 size={12} />
                            <span class="truncate">{workingBranch(w())}</span>
                        </span>
                    )}
                </Show>
            </div>
            <div class="menu-sep" />
            <Show when={revealsIn(st().id)}>
                <button role="menuitem" class="menu-item" onClick={() => (close(), void revealPath(st().cwd).catch(reportError))}>
                    <FolderOpen size={14} />
                    <span class="menu-item-name">Reveal in Finder</span>
                </button>
            </Show>
            <button role="menuitem" class="menu-item" onClick={async () => (close(), (await copyText(st().cwd)) && toast("Copied the folder path", "success"))}>
                <Copy size={14} />
                <span class="menu-item-name">Copy folder path</span>
            </button>
            <button role="menuitem" class="menu-item" onClick={() => (close(), newSession(homeFolderOf(p.handle.id, st().cwd), machineFor(p.handle.id)))}>
                <SquarePen size={14} />
                <span class="menu-item-name">New session</span>
            </button>
            <button role="menuitem" class="menu-item" onClick={() => (close(), setMcpOpen({}))}>
                <Plug size={14} />
                <span class="menu-item-name">MCP servers</span>
            </button>
        </Menu>
    );
}
