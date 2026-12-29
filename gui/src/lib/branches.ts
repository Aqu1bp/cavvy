import { createMemo } from "solid-js";
import type { GitBranchEntry, GitBranchList, GitPrListInfo, GitSyncInfo, SessionSummary } from "@shared/protocol";
import { parsePrRef } from "@shared/git-pr-ref";
import { ago } from "./format";

/** "↑2 ↓3" as words, for the chip's label and the dialog. */
export function syncWords(s: GitSyncInfo | undefined): string {
    if (!s?.upstream) return s && !s.detached ? "No upstream" : "";
    if (s.gone) return `${s.upstream} is gone`;
    if (!s.ahead && !s.behind) return `Up to date with ${s.upstream}`;
    return `${s.upstream}: ${[s.ahead ? `${s.ahead} ahead` : "", s.behind ? `${s.behind} behind` : ""].filter(Boolean).join(", ")}`;
}

type Choice = {
    branch: GitBranchEntry;
    kind: "current" | "local" | "remote";
} | {
    branch: GitBranchEntry;
    kind: "worktree";
    path: string;
    session?: SessionSummary;
};

// One pass over the folder's machine. A session in a subdirectory also
// belongs to each enclosing worktree. The first session wins equal times.
function latestSessions(paths: Set<string>, sessions: readonly SessionSummary[], machine?: string) {
    const latest = new Map<string, SessionSummary>();
    for (const s of sessions) {
        if (s.archived || (s.machine ?? "") !== (machine ?? "")) continue;
        const cwd = s.cwd;
        for (let end = cwd.length; end > 0; end = cwd.lastIndexOf("/", end - 1)) {
            const path = cwd.slice(0, end);
            if (!paths.has(path)) continue;
            const before = latest.get(path);
            if (!before || s.updatedAt > before.updatedAt) latest.set(path, s);
        }
    }
    return latest;
}

/** Rebuild the choices when Git or a session changes. Typing only filters them. */
export function createBranchSearch(list: () => GitBranchList | undefined, sessions: () => readonly SessionSummary[], machine?: string) {
    const index = createMemo(() => {
        const l = list();
        if (!l) return;
        const names = new Set<string>(), tracked = new Set<string>(), paths = new Set<string>();
        const local: Choice[] = [], elsewhere: Choice[] = [];
        for (const branch of l.local) {
            names.add(branch.name);
            if (branch.upstream) tracked.add(branch.upstream);
            if (branch.name === l.current) local.push({ kind: "current", branch });
            else if (branch.worktree && !branch.worktreeGone) {
                paths.add(branch.worktree);
                elsewhere.push({ kind: "worktree", branch, path: branch.worktree });
            } else local.push({ kind: "local", branch });
        }
        const rows = [...local, ...elsewhere];
        for (const branch of l.remote) if (!tracked.has(branch.name)) rows.push({ kind: "remote", branch });
        return { l, names, paths, rows };
    });
    const choices = createMemo(() => {
        const data = index();
        if (!data?.paths.size) return data?.rows;
        const latest = latestSessions(data.paths, sessions(), machine);
        return data.rows.map((r) => r.kind === "worktree" ? { ...r, session: latest.get(r.path) } : r);
    });
    return (input: string) => {
        const data = index();
        if (!data) return;
        const query = input.trim(), low = query.toLowerCase();
        // A bare number is a valid branch name. Only the PR picker takes it as a number.
        const pr = /^\d+$/.test(query) ? undefined : parsePrRef(query)?.number;
        const rows = choices()!;
        return {
            query, pr, from: `From ${data.l.current ?? "HEAD"}`,
            suggested: !query ? data.l.suggested : undefined,
            create: query && pr === undefined && !data.names.has(query) ? query : undefined,
            rows: low ? rows.filter((r) => r.branch.name.toLowerCase().includes(low)) : rows,
        };
    };
}

export const prNumber = (s: string) => parsePrRef(s)?.number;
type PrRow = { key: string; label: string; desc?: string; end?: string; ref: string; unlisted?: boolean };

export function pullRequestRows(list: GitPrListInfo | undefined, input: string): PrRow[] {
    const query = input.trim(), words = query.toLowerCase();
    const ref = parsePrRef(query);
    // An explicit URL names a repository. Never turn another repo's PR
    // into a local one with the same number. The server checks the URL.
    const other = ref?.repo && ref.repo.toLowerCase() !== list?.repo.toLowerCase();
    const rows: PrRow[] = [];
    let exactRow: PrRow | undefined;
    for (const pr of other ? [] : list?.prs ?? []) {
        const exact = ref?.number === pr.number;
        if (words && !exact && !`#${pr.number} ${pr.title} ${pr.branch} ${pr.author}`.toLowerCase().includes(words)) continue;
        const row = {
            key: String(pr.number), label: `#${pr.number} ${pr.title}`,
            desc: [pr.author, pr.branch, pr.draft ? "Draft" : "", pr.fork ? "From a fork" : ""].filter(Boolean).join(" · "),
            end: pr.updatedAt ? ago(pr.updatedAt) : undefined,
            ref: exact && ref.repo ? query : `#${pr.number}`,
        };
        if (exact) exactRow = row;
        else rows.push(row);
    }
    if (exactRow) rows.unshift(exactRow);
    else if (ref) rows.unshift({ key: `n${ref.number}`, label: `Pull request #${ref.number}`, desc: ref.repo, ref: query, unlisted: true });
    return rows;
}
