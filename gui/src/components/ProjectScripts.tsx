// Project scripts in the title line: a button that runs the project's last-used
// (or first) script, and a menu of them all, to run, add, edit, reorder or delete.
// A script runs only on a click here, in a terminal tab of this session's folder,
// except the one marked to run in each worktree created from the GUI (WorktreeDialogs).

import { createEffect, createSignal, For, lazy, on, onCleanup, Show, Suspense } from "solid-js";
import { Dynamic } from "solid-js/web";
import { ArrowUp, Bug, ChevronDown, Download, FlaskConical, Hammer, ListChecks, Pencil, Play, Plus, Trash2 } from "lucide-solid";
import { SCRIPT_LIMITS, type ProjectScript, type ProjectScripts as ScriptList, type ScriptIcon } from "@shared/protocol";
import { app, rpcFor } from "../state/app";
import { connFor } from "../state/machines";
import { reportError } from "../state/toasts";
import { terminalActions } from "../state/ui";
import { Popover } from "./ui/Popover";
import { tildify } from "@words/format";

/** Not in the startup bundle: fetched as the pointer or the keyboard reaches what opens it. */
const dialog = () => import("./ScriptDialog");
const ScriptDialog = lazy(dialog);

export const ICONS: Record<ScriptIcon, { icon: typeof Play; label: string }> = {
    play: { icon: Play, label: "Run" },
    test: { icon: FlaskConical, label: "Test" },
    lint: { icon: ListChecks, label: "Lint" },
    build: { icon: Hammer, label: "Build" },
    setup: { icon: Download, label: "Setup" },
    debug: { icon: Bug, label: "Debug" },
};

export const ScriptGlyph = (p: { icon?: ScriptIcon; size: number }) => <Dynamic component={ICONS[p.icon ?? "play"].icon} size={p.size} />;

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `sessionId`: the session in view, whose machine the scripts are kept and run on (another machine's, opened here: rpcFor). */
export function ProjectScripts(p: { cwd: string; sessionId?: string }) {
    const link = () => rpcFor(p.sessionId);
    const online = () => connFor(p.sessionId) === "open";
    const [list, setList] = createSignal<ScriptList>();
    const [failed, setFailed] = createSignal<string>();
    const [open, setOpen] = createSignal(false);
    const [editing, setEditing] = createSignal<{ script?: ProjectScript }>();
    const [confirming, setConfirming] = createSignal<string>();
    let anchor: HTMLDivElement | undefined;
    let loads = 0;

    const load = async () => {
        if (!online()) return;
        const n = ++loads;
        try {
            const result = await link().call("scripts.list", { cwd: p.cwd });
            if (n === loads) (setList(result), setFailed(undefined));
        } catch (e) {
            if (n === loads) (setList(undefined), setFailed(message(e)));
        }
    };
    createEffect(on([() => p.cwd, link], () => (setList(undefined), void load())));
    // Other windows' edits: told by the server, and caught up on after a reconnect or on coming back to the window.
    createEffect(on(link, (l) => {
        const offEvent = l.onEvent((e) => { if (e.type === "scripts.changed" && (!list() || list()!.project === e.project)) void load(); });
        const offState = l.onState((s) => { if (s === "open") void load(); });
        onCleanup(() => (offEvent(), offState()));
    }));
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    onCleanup(() => window.removeEventListener("focus", onFocus));

    const scripts = () => list()?.scripts ?? [];
    const main = () => scripts().find((s) => s.id === list()?.lastUsed) ?? scripts()[0];
    const close = () => (setOpen(false), setConfirming(undefined));
    // Fresh each time: another Cavvy server's windows don't hear of changes here, and a focus refetch can race a save.
    const openMenu = () => (setOpen(true), void load(), void dialog());
    const run = (script: ProjectScript) => {
        close();
        if (!terminalActions.runScript) return reportError(new Error("The terminal isn't available here."));
        terminalActions.runScript(p.cwd, script);
    };
    const edit = (script?: ProjectScript) => (close(), setEditing({ script }));
    const remove = async (script: ProjectScript) => {
        setConfirming(undefined);
        try {
            await link().call("scripts.delete", { cwd: p.cwd, id: script.id });
        } catch (e) {
            reportError(e);
        }
        await load();
    };
    const moveUp = async (index: number) => {
        const ids = scripts().map((s) => s.id);
        if (index < 1) return;
        [ids[index - 1], ids[index]] = [ids[index]!, ids[index - 1]!];
        try {
            setList(await link().call("scripts.reorder", { cwd: p.cwd, ids }));
        } catch (e) {
            reportError(e);
            await load();
        }
    };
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
                                    <button class="icon-btn icon-btn-sm" title="Move up" aria-label={`Move ${s.name} up`} disabled={offline() || i() === 0} onClick={() => void moveUp(i())}>
                                        <ArrowUp size={13} />
                                    </button>
                                    <button class="icon-btn icon-btn-sm" title="Edit" aria-label={`Edit ${s.name}`} disabled={offline()} onClick={() => edit(s)}>
                                        <Pencil size={13} />
                                    </button>
                                    <button class="icon-btn icon-btn-sm" title="Delete" aria-label={`Delete ${s.name}`} disabled={offline()} onClick={() => setConfirming(s.id)}>
                                        <Trash2 size={13} />
                                    </button>
                                </div>
                            }
                        >
                            <div class="scripts-row scripts-row-confirm">
                                <span class="scripts-confirm truncate">Delete “{s.name}”?</span>
                                <button class="btn btn-sm btn-danger" ref={(el) => requestAnimationFrame(() => el.focus())} onClick={() => void remove(s)}>Delete</button>
                                <button class="btn btn-sm" onClick={() => setConfirming(undefined)}>Keep</button>
                            </div>
                        </Show>
                    )}
                </For>
                <Show when={list()}>
                    <Show when={scripts().length}>
                        <div class="menu-sep" />
                    </Show>
                    <button class="menu-item" disabled={offline() || scripts().length >= SCRIPT_LIMITS.perProject} title={scripts().length >= SCRIPT_LIMITS.perProject ? `At most ${SCRIPT_LIMITS.perProject} scripts` : undefined} onClick={() => edit()}>
                        <Plus size={14} />
                        <span class="menu-item-name">{scripts().length ? "Add script…" : "Add your first script…"}</span>
                    </button>
                </Show>
            </Popover>
            {/* Its own boundary: the title bar stays as it is while the dialog loads. */}
            <Suspense>
                <Show when={editing()}>
                    {(e) => <ScriptDialog cwd={p.cwd} link={link()} online={online()} scripts={scripts()} script={e().script} onClose={() => setEditing(undefined)} onSaved={() => void load()} />}
                </Show>
            </Suspense>
        </>
    );
}
