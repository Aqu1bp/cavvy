// Cavvy's own folder panel, everywhere (the desktop app too: never the system's), browsing the file system of the
// machine the folder is for. New folder makes one where it's looking, as the system's panel could. The button opens
// the folder the path field names (lib/folder-pick.ts): a path typed there needn't be gone to first.

import { createEffect, createResource, createSignal, For, on, Show } from "solid-js";
import { ArrowUp, CircleAlert, Folder, FolderPlus, Home as HomeIcon } from "lucide-solid";
import { app, rpc } from "../state/app";
import { folderPickerOpen, setFolderPickerOpen } from "../state/ui";
import { folderWanted, listClick } from "../lib/folder-pick";
import { Dialog } from "./ui/Dialog";
import "../styles/folder-picker.css";

type Listing = { path: string; parent?: string; dirs: string[] } | undefined;

export function FolderPicker() {
    let field: HTMLInputElement | undefined;
    const [path, setPath] = createSignal("");
    const [typed, setTyped] = createSignal("");
    // New folder: the name being typed (undefined: not naming one), what went wrong, and whether it's being made.
    const [naming, setNaming] = createSignal<string>();
    const [nameError, setNameError] = createSignal<string>();
    const [making, setMaking] = createSignal(false);
    // Why the path asked for (typed, or the one it started at) can't be shown or opened.
    const [pathError, setPathError] = createSignal<string>();
    // The typed path is being checked before it's opened.
    const [opening, setOpening] = createSignal(false);
    const link = () => folderPickerOpen()?.link ?? rpc;
    const said = (e: unknown) => (e instanceof Error ? e.message : String(e));
    const [listing, { refetch }] = createResource<Listing, string>(
        () => (app.conn === "open" && folderPickerOpen() ? path() || "~" : undefined),
        // A path that isn't a folder lists nothing and says why. Only the answer for where the panel is now speaks.
        async (p): Promise<Listing> => {
            const still = () => (path() || "~") === p;
            try {
                const l = await link().call("fs.dirs", { path: p });
                if (still()) setPathError(undefined);
                return l;
            } catch (e) {
                // Not under a path typed since.
                if (still() && typed() === path()) setPathError(said(e));
                return undefined;
            }
        },
    );
    /** Sent somewhere (a row, Up, Home, Enter): the field says where at once, so the button opens that folder. */
    const go = (p: string) => {
        setTyped(p);
        // The same path again (Enter on one that wasn't a folder): asked again.
        if (p === path()) void refetch();
        else setPath(p);
    };
    const stopNaming = () => {
        setNaming(undefined);
        setNameError(undefined);
    };
    createEffect(
        on(folderPickerOpen, (o) => {
            stopNaming();
            setPathError(undefined);
            entered = undefined;
            if (!o) return;
            const start = o.start ?? (app.homeCwd ? app.homeCwd.replace(/\/[^/]+\/?$/, "") || "~" : "~");
            setTyped(start);
            setPath(start);
        }),
    );
    // The folder as the machine names it (~ in full), unless something else was typed while it was on its way.
    createEffect(on(listing, (l) => l && typed() === path() && setTyped(l.path)));
    // Somewhere else: a name half-typed for the last folder isn't carried there.
    createEffect(on(path, stopNaming, { defer: true }));
    const choose = (p: string | undefined) => {
        const request = folderPickerOpen();
        setFolderPickerOpen(undefined);
        request?.then(p);
    };
    const close = () => choose(undefined);
    // The folder the last click in the list went into: a double-click's second click opens it (lib/folder-pick.ts).
    let entered: string | undefined;
    const onList = (e: MouseEvent) => {
        const row = (e.target as Element).closest<HTMLElement>("[data-dir]")?.dataset.dir;
        const does = listClick(entered, { count: e.detail, row });
        entered = does.entered;
        if (does.open) choose(does.open);
        else if (does.go) go(does.go);
    };
    const wanted = () => folderWanted({ typed: typed(), listed: listing()?.path, loading: listing.loading });
    /** The button: the folder the field names, checked first when it isn't the one listed. */
    const open = async () => {
        const want = wanted();
        const request = folderPickerOpen();
        if (!want || opening()) return;
        if (!want.check) return choose(want.path);
        setOpening(true);
        try {
            const there = await link().call("fs.dirs", { path: want.path });
            // Closed meanwhile (Cancel, Escape): nothing opens.
            if (folderPickerOpen() === request) choose(there.path);
        } catch (e) {
            if (folderPickerOpen() !== request) return;
            setPathError(said(e));
            // Back in the field, to put the path right.
            field?.focus();
        } finally {
            setOpening(false);
        }
    };
    /** Made where it's looking, then gone into: "Open this folder" opens it. */
    const make = async () => {
        const where = listing()?.path;
        const name = naming()?.trim();
        if (!where || making()) return;
        if (!name) return stopNaming();
        setMaking(true);
        try {
            const made = await link().call("fs.mkdir", { path: where, name });
            stopNaming();
            go(made.path);
        } catch (e) {
            setNameError(said(e));
        } finally {
            setMaking(false);
        }
    };
    return (
        <Dialog
            open={Boolean(folderPickerOpen())}
            // Escape while naming a new folder leaves the name, not the panel.
            onClose={() => (naming() !== undefined ? stopNaming() : close())}
            title={folderPickerOpen()?.title ?? "Open a project folder"}
            width={500}
            edge
            footer={
                <>
                    <button type="button" class="btn btn-ghost dlg-foot-left" disabled={!listing() || naming() !== undefined} onClick={() => setNaming("")}>
                        <FolderPlus size={14} />
                        New folder
                    </button>
                    <button type="button" class="btn" onClick={close}>
                        Cancel
                    </button>
                    <Show
                        when={naming() !== undefined}
                        fallback={
                            <button type="button" class="btn btn-primary" disabled={!wanted() || making() || opening()} onClick={() => void open()}>
                                {folderPickerOpen()?.action ?? "Open this folder"}
                            </button>
                        }
                    >
                        <button type="button" class="btn btn-primary" disabled={!naming()?.trim() || making()} onMouseDown={(e) => e.preventDefault()} onClick={() => void make()}>
                            Create folder
                        </button>
                    </Show>
                </>
            }
        >
            <div class="fpick-bar">
                <button type="button" class="icon-btn" aria-label="Home" title="Home" onClick={() => go("~")}>
                    <HomeIcon size={15} />
                </button>
                <button type="button" class="icon-btn" aria-label="Up" title="Up" disabled={!listing()?.parent} onClick={() => listing()?.parent && go(listing()!.parent!)}>
                    <ArrowUp size={15} />
                </button>
                <input ref={field} autofocus aria-label="Folder path" class="input mono fpick-path" aria-invalid={Boolean(pathError()) || undefined} aria-describedby={pathError() ? "folder-path-error" : undefined} value={typed()} onInput={(e) => (setTyped(e.currentTarget.value), setPathError(undefined))} onKeyDown={(e) => e.key === "Enter" && typed().trim() && go(typed().trim())} spellcheck={false} autocapitalize="off" />
            </div>
            <div class="fpick-list" role="listbox" aria-label="Folders" onClick={onList}>
                <Show when={pathError()}>{(m) => <p class="fpick-error" id="folder-path-error" role="alert"><CircleAlert size={14} />{m()}</p>}</Show>
                <Show when={naming() !== undefined}>
                    <div class="fpick-new">
                        <div class="fpick-row fpick-naming">
                            <FolderPlus size={15} />
                            <input
                                ref={(el) => requestAnimationFrame(() => el.focus())}
                                class="fpick-name"
                                aria-label="New folder name"
                                aria-invalid={Boolean(nameError()) || undefined}
                                aria-describedby={nameError() ? "folder-name-error" : undefined}
                                placeholder="Folder name"
                                value={naming() ?? ""}
                                disabled={making()}
                                spellcheck={false}
                                autocapitalize="off"
                                onInput={(e) => (setNaming(e.currentTarget.value), setNameError(undefined))}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                        e.preventDefault();
                                        void make();
                                    }
                                }}
                                onBlur={() => !making() && !naming()?.trim() && stopNaming()}
                            />
                        </div>
                        <Show when={nameError()}>{(m) => <p class="fpick-error" id="folder-name-error" role="alert"><CircleAlert size={14} />{m()}</p>}</Show>
                    </div>
                </Show>
                <Show when={!listing.loading} fallback={<p class="fpick-empty">Loading…</p>}>
                    <For each={listing()?.dirs} fallback={<Show when={naming() === undefined && listing()}><p class="fpick-empty">No folders here.</p></Show>}>
                        {(d) => (
                            <button type="button" role="option" aria-selected={false} class="fpick-row" data-dir={`${listing()!.path}/${d}`}>
                                <Folder size={15} />
                                <span class="truncate">{d}</span>
                            </button>
                        )}
                    </For>
                </Show>
            </div>
        </Dialog>
    );
}
