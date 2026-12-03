// A list's search (docs/pull-requests.md, "Lists and saved views"): GitHub's syntax, kept to the repository the
// page shows. What names another repository or another kind (repo:, org:, user:, is:pr, is:issue) is left out.

const QUALIFIER = /^-?(?:repo|org|user|owner|is|type|in-repo):/i;

/** The query's words, quotes kept together ("label:\"good first issue\""). */
export function words(query: string): string[] {
    const out: string[] = [];
    const re = /(?:[^\s"]+|"[^"]*"?)+/g;
    for (const m of query.matchAll(re)) out.push(m[0]);
    return out;
}

/** `query` for `repo`'s pull requests (`kind` pr) or issues, newest updated first unless it sorts itself. */
export function scopedQuery(repo: string, kind: "pr" | "issue", query: string): string {
    const kept = words(query.slice(0, 1000)).filter((w) => {
        if (!QUALIFIER.test(w)) return true;
        const [key, value] = [w.replace(/^-/, "").split(":")[0]!.toLowerCase(), w.split(":").slice(1).join(":").toLowerCase().replace(/"/g, "")];
        // is:open, is:merged, is:draft and the like stay; only the kind and other repositories go.
        return key === "is" && !["pr", "pull-request", "issue"].includes(value);
    });
    const sorts = kept.some((w) => /^sort:/i.test(w));
    return [`repo:${repo}`, kind === "pr" ? "is:pr" : "is:issue", ...kept, ...(sorts ? [] : ["sort:updated-desc"])].join(" ");
}
