// Files, search and editors.

/**
 * A line Search in project found: its number (1-based) and the line, cut to a part around its first match when it's
 * long (`from`: the characters cut off its start), with where the matches are in that part (UTF-16 offsets).
 */
export interface SearchHit {
    line: number;
    preview: { text: string; ranges: [number, number][]; from?: number };
}

/** A file's hits, in line order; `more`: it has more than were sent. */
export interface SearchFileHits {
    path: string;
    hits: SearchHit[];
    more?: boolean;
}

/**
 * What Search in project found, by file (paths relative to the session's folder). `truncated`: it stopped at the cap
 * (or, the scan, at its most files); `timedOut`: at its time limit. `via`: ripgrep, git grep or Cavvy's own scan.
 * `skippedLarge`: files the scan didn't read for their size. `cancelled`: a newer search (or fs.searchCancel) stopped it.
 */
export interface ProjectSearchResult {
    files: SearchFileHits[];
    matches: number;
    truncated: boolean;
    via: "rg" | "git" | "js";
    timedOut?: boolean;
    skippedLarge?: number;
    cancelled?: boolean;
}

/**
 * A file of the session's, for the file viewer. `path`: absolute, as named; `rel`: from the session's folder. Text
 * comes whole up to a cap (`large` past it), an image as its bytes, anything else that isn't text as `binary`.
 * `version`: what a save of it names (fs.save); `rev`: what asking for it again names (fs.document's `have`).
 */
export type FileContent = { path: string; rel: string; size: number } & (
    | { kind: "text"; text: string; version?: string; rev?: string }
    | { kind: "image"; mediaType: string; data: string; rev?: string }
    | { kind: "binary" }
    | { kind: "large" }
);

/** An editor Cavvy knows, and whether it's on this machine (the server's). */
export interface EditorInfo {
    id: string;
    name: string;
    installed: boolean;
    /** It can open a file at a line (an app found only as a bundle can't). */
    lines: boolean;
}

export interface FilesMethods {
    /** `limit`: how many at most (12 unless given, 200 at most). */
    "fs.mentions": { params: { cwd: string; query: string; limit?: number }; result: string[] };
    /** Direct children for Add to chat, relative to the project. Folders end in /. */
    "fs.children": { params: { cwd: string; dir: string }; result: string[] };
    "fs.dirs": { params: { path: string }; result: { path: string; parent?: string; dirs: string[] } };
    /** A new, empty folder `name` in the folder `path` (Open a project folder's New folder): its absolute path. */
    "fs.mkdir": { params: { path: string; name: string }; result: { path: string } };
    /** The editors Cavvy knows, and the one chosen in settings. */
    "editors.list": { params: Record<string, never>; result: { editors: EditorInfo[]; selected?: string } };
    /**
     * Open a file (at a line) or a project folder in the chosen editor, on the
     * server's machine. The path is resolved against the session's folder (or
     * `cwd`, a project open in Cavvy) and must be inside its workspace roots.
     */
    /** `gitToken`: a file a Git listing showed redacted (GitFileDiff.pathToken), instead of `path`. */
    "fs.open": { params: { sessionId?: string; cwd?: string; path?: string; gitToken?: string; line?: number; col?: number; folder?: boolean; /** One of editors.list, rather than the one chosen in Settings. */ editor?: string }; result: { editor: string } };
    /** Which of these paths (from agent text) are files inside the session's roots: each one's absolute path, or null. At most 200. */
    "fs.exists": { params: { sessionId?: string; cwd?: string; paths: string[] }; result: (string | null)[] };
    /** A PNG, JPEG, GIF or WebP file anywhere on this machine (judged by its bytes; a relative path is the session's), for showing an image the model's reply names. */
    "fs.image": { params: { sessionId?: string; cwd?: string; path: string }; result: { mediaType: string; data: string } };
    /** Go to file: the files of the session's folder (as @-mentions list them: ignored ones left out) that best match `query`, best first. */
    "fs.files": { params: { sessionId?: string; cwd?: string; query: string; limit?: number }; result: { paths: string[] } };
    /**
     * Search in project: text in the session's folder, nothing outside it. A window's newer search (or fs.searchCancel)
     * stops its last one, which answers with `cancelled`. A query that can't be searched for is refused ("invalid").
     */
    "fs.search": { params: { sessionId?: string; cwd?: string; query: string; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean }; result: ProjectSearchResult };
    /** Stop this window's search under way, if any (`sessionId`: the session it was for, so it goes to that session's machine). */
    "fs.searchCancel": { params: { sessionId?: string }; result: null };
    /** The Files tab works in the inspected project before a session, or the session's own folder. */
    /** `have`: the `rev` of the copy the asker holds. While the file is that still, the answer is "same" without it. */
    "fs.document": { params: { cwd: string; sessionId?: string; path: string; have?: string }; result: FileContent | { kind: "same" } };
    "fs.save": { params: { cwd: string; sessionId?: string; path: string; version: string; text: string }; result: null };
    /** A file inside the session's folders, for the file viewer: refused ("outside") past them, links followed included. */
    "fs.read": { params: { sessionId?: string; cwd?: string; path: string }; result: FileContent };
}
