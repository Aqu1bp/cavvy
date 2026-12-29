// Project scripts in the title line: a button that runs the project's last-used
// (or first) script, and a menu of them all, to run, add, edit, reorder or delete.
// A script runs only on a click here, in a terminal tab of this session's folder,
// except the one marked to run in each worktree created from the GUI (WorktreeDialogs).

import { createMemo, createSignal, For, lazy, onCleanup, Show, Suspense } from "solid-js";
import { Dynamic } from "solid-js/web";
import { ArrowUp, Bug, ChevronDown, Download, FlaskConical, Hammer, ListChecks, Pencil, Play, Plus, Trash2 } from "lucide-solid";
import { SCRIPT_LIMITS, type ProjectScript, type ScriptIcon } from "@shared/protocol";
import { app, reportError } from "../state/app";
import { projectScripts } from "../state/project-scripts";
import { terminalActions } from "../state/ui";
import { Popover } from "./ui/Popover";
import { tildify } from "../lib/format";

/** Not in the startup bundle: fetched as the pointer or the keyboard reaches what opens it. */
const dialog = () => import("./ScriptDialog");
const ScriptDialog = lazy(dialog);

const ICONS: Record<ScriptIcon, typeof Play> = {
    play: Play, test: FlaskConical, lint: ListChecks, build: Hammer, setup: Download, debug: Bug,
};

export const ScriptGlyph = (p: { icon?: ScriptIcon; size: number }) => <Dynamic component={ICONS[p.icon ?? "play"]} size={p.size} />;

export function ProjectScripts(p: { cwd: string; sessionId?: string }) {
    const project = createMemo(() => projectScripts(p.sessionId, p.cwd));
    return <Show when={project()} keyed>{(at) => <ScriptsMenu at={at} />}</Show>;
}

function ScriptsMenu(p: { at: ReturnType<typeof projectScripts> }) {
    const { online, list, error: failed, main, scripts, refresh, change, writing, full, cwd } = p.at;
    const [open, setOpen] = createSignal(false);
    const [editing, setEditing] = createSignal<{ script?: ProjectScript }>();
    const [confirming, setConfirming] = createSignal<string>();
    let anchor: HTMLDivElement | undefined;
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    onCleanup(() => window.removeEventListener("focus", onFocus));

    const close = () => (setOpen(false), setConfirming(undefined));
    // Fresh each time: another Cavvy server's windows don't hear of changes here, and a focus refetch can race a save.
    const openMenu = () => (setOpen(true), void refresh(), void dialog());
    const run = (script: ProjectScript) => {
        close();
        if (!terminalActions.runScript) return reportError(new Error("The terminal isn't available here."));
        terminalActions.runScript(cwd, script);
    };
    const edit = (script?: ProjectScript) => (close(), setEditing({ script }));
    const offline = () => !online();

    return (
        <>
            <div ref={anchor} class="scripts" data-open={open() || undefined}>
                <Show
                    when={main()}
                    fallback={
                        // None yet, and nothing to say about the file: adding one is all the menu would offer.
                        <Show
                            when={list() && !failed() && !list()!.setAside}
                            fallback={
                                <button class="scripts-run solo" title="Project scripts" aria-label="Project scripts" aria-haspopup="menu" aria-expanded={open()} onClick={() => (open() ? close() : openMenu())}>
                                    <Play size={14} />
                                </button>
                            }
                        >
                            <button class="scripts-add" title="Add script" aria-label="Add script" disabled={offline()} onPointerEnter={() => void dialog()} onFocus={() => void dialog()} onClick={() => edit()}>
                                <Play size={14} /> <span class="scripts-add-word">Add script</span>
                            </button>
                        </Show>
                    }
                >
                    {(s) => (
                        <>
                            <button class="scripts-run" title={`Run “${s().name}”: ${s().command}`} aria-label={`Run script ${s().name}`} disabled={offline()} onClick={() => run(s())}>
                                <ScriptGlyph icon={s().icon} size={14} />
                            </button>
                            <button class="scripts-more" title="Project scripts" aria-label="Project scripts" aria-haspopup="menu" aria-expanded={open()} onClick={() => (open() ? close() : openMenu())}>
                                <ChevronDown size={13} />
                            </button>
                        </>
                    )}
                </Show>
            </div>
            <Popover open={open()} anchor={() => anchor} onClose={close} align="end" width={284} class="menu scripts-menu">
                <div class="menu-label">Project scripts</div>
                <Show when={failed()}>
                    <div class="menu-note tone-err scripts-note">{failed()}</div>
                </Show>
                <Show when={list()?.setAside}>
                    {(aside) => (
                        <div class="menu-note scripts-note" title={aside().file}>
                            {aside().count === 1 ? "1 broken entry" : `${aside().count} broken entries`} in {tildify(aside().file, app.hello?.homeDir)}
                        </div>
                    )}
                </Show>
                <Show when={list() && !scripts().length}>
                    <div class="menu-note scripts-note">
                        Run <code>bun run dev</code> or <code>npm test</code> in one click.
                    </div>
                </Show>
                <For each={scripts()}>
                    {(s, i) => (
                        <Show
                            when={confirming() === s.id}
                            fallback={
                                <div class="scripts-row">
                                    <button class="scripts-row-main" title={s.command} disabled={offline()} onClick={() => run(s)}>
                                        <span class="scripts-row-icon"><ScriptGlyph icon={s.icon} size={14} /></span>
                                        <span class="scripts-row-name truncate">{s.name}</span>
                                        <Show when={s.runOnWorktreeCreate}>
                                            <span class="tag" title="Runs in each new worktree">Setup</span>
                                        </Show>
                                    </button>
                                    <button class="icon-btn icon-btn-sm" title="Move up" aria-label={`Move ${s.name} up`} disabled={offline() || writing() || i() === 0} onClick={() => void change("up", s.id)}>
                                        <ArrowUp size={13} />
                                    </button>
                                    <button class="icon-btn icon-btn-sm" title="Edit" aria-label={`Edit ${s.name}`} disabled={offline()} onClick={() => edit(s)}>
                                        <Pencil size={13} />
                                    </button>
                                    <button class="icon-btn icon-btn-sm" title="Delete" aria-label={`Delete ${s.name}`} disabled={offline() || writing()} onClick={() => setConfirming(s.id)}>
                                        <Trash2 size={13} />
                                    </button>
                                </div>
                            }
                        >
                            <div class="scripts-row scripts-row-confirm">
                                <span class="scripts-confirm truncate">Delete “{s.name}”?</span>
                                <button class="btn btn-sm btn-danger" ref={(el) => requestAnimationFrame(() => el.focus())} disabled={offline() || writing()} onClick={() => { setConfirming(undefined); void change("delete", s.id); }}>Delete</button>
                                <button class="btn btn-sm" onClick={() => setConfirming(undefined)}>Keep</button>
                            </div>
                        </Show>
                    )}
                </For>
                <Show when={list()}>
                    <Show when={scripts().length}>
                        <div class="menu-sep" />
                    </Show>
                    <button class="menu-item" disabled={offline() || full()} title={full() ? `At most ${SCRIPT_LIMITS.perProject} scripts` : undefined} onClick={() => edit()}>
                        <Plus size={14} />
                        <span class="menu-item-name">{scripts().length ? "Add script…" : "Add your first script…"}</span>
                    </button>
                </Show>
            </Popover>
            {/* Its own boundary: the title bar stays as it is while the dialog loads. */}
            <Suspense>
                <Show when={editing()}>
                    {(e) => <ScriptDialog at={p.at} script={e().script} onClose={() => setEditing(undefined)} />}
                </Show>
            </Suspense>
        </>
    );
}
