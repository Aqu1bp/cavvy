// Saved views (docs/pull-requests.md, "Lists and saved views"): kept by the Cavvy the window is connected to, in
// ~/.cavvy/github/views.json (0600). The built-in views are always there: only whether each is hidden is kept.

import { join } from "path";
import { cavvyHome } from "../config/paths";
import { readJson, writeJson } from "../config/settings";
import { ghError } from "./gh";
import { BUILTIN_VIEWS, type GhSavedView } from "./types";

interface ViewsFile {
    /** The user's own views. */
    views?: GhSavedView[];
    /** Built-in views' ids that are hidden. */
    hidden?: string[];
}

const MAX_VIEWS = 200;

export function viewsFile(home = cavvyHome()): string {
    return join(home, "github", "views.json");
}

function read(file: string): ViewsFile {
    const v = readJson<ViewsFile>(file);
    return v && typeof v === "object" ? v : {};
}

/** Every view: the built-in ones (hidden ones marked), then the user's, in the order saved. */
export function listViews(file = viewsFile()): GhSavedView[] {
    const f = read(file);
    const hidden = new Set(Array.isArray(f.hidden) ? f.hidden : []);
    const own = (Array.isArray(f.views) ? f.views : []).filter((v) => v && typeof v.id === "string" && !BUILTIN_VIEWS.some((b) => b.id === v.id));
    return [...BUILTIN_VIEWS.map((b) => ({ ...b, ...(hidden.has(b.id) ? { hidden: true } : {}) })), ...own];
}

function checked(v: unknown): GhSavedView {
    const x = v as Partial<GhSavedView> | undefined;
    if (!x || typeof x !== "object") throw ghError("invalid", "That isn't a view.");
    if (typeof x.id !== "string" || !/^[A-Za-z0-9:_-]{1,64}$/.test(x.id)) throw ghError("invalid", "A view needs an id.");
    if (x.kind !== "pr" && x.kind !== "issue") throw ghError("invalid", "A view lists pull requests or issues.");
    if (typeof x.name !== "string" || !x.name.trim() || x.name.length > 100) throw ghError("invalid", "Name the view (up to 100 characters).");
    if (typeof x.query !== "string" || x.query.length > 1000) throw ghError("invalid", "The search is too long.");
    if (x.repo !== undefined && (typeof x.repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(x.repo))) throw ghError("invalid", "That isn't a repository.");
    return { id: x.id, kind: x.kind, name: x.name.trim(), query: x.query.trim(), ...(x.hidden ? { hidden: true } : {}), ...(x.repo ? { repo: x.repo } : {}) };
}

/** Adds or replaces (by id) a view; for a built-in one, only whether it's hidden changes. */
export function saveView(view: GhSavedView, file = viewsFile()): GhSavedView[] {
    const f = read(file);
    const builtin = BUILTIN_VIEWS.find((b) => b.id === view?.id);
    if (builtin) {
        const hidden = new Set(Array.isArray(f.hidden) ? f.hidden : []);
        if (view.hidden) hidden.add(builtin.id);
        else hidden.delete(builtin.id);
        writeJson(file, { ...f, hidden: [...hidden] }, 0o600);
        return listViews(file);
    }
    const v = checked(view);
    const views = (Array.isArray(f.views) ? f.views : []).filter((x) => x?.id !== v.id);
    const at = (Array.isArray(f.views) ? f.views : []).findIndex((x) => x?.id === v.id);
    if (at >= 0) views.splice(at, 0, v);
    else {
        if (views.length >= MAX_VIEWS) throw ghError("invalid", `Up to ${MAX_VIEWS} views can be saved.`);
        views.push(v);
    }
    writeJson(file, { ...f, views }, 0o600);
    return listViews(file);
}

export function deleteView(id: string, file = viewsFile()): GhSavedView[] {
    if (BUILTIN_VIEWS.some((b) => b.id === id)) throw ghError("invalid", "A built-in view can be hidden, not deleted.");
    const f = read(file);
    const views = (Array.isArray(f.views) ? f.views : []).filter((x) => x?.id !== id);
    writeJson(file, { ...f, views }, 0o600);
    return listViews(file);
}
