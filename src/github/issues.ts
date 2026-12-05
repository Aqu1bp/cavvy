// Issues: the list, one read whole, a new one, what changes one (GhIssueAction), and New issue's templates: Markdown
// ones from GraphQL (Repository.issueTemplates), forms and config.yml from .github/ISSUE_TEMPLATE over REST (GraphQL
// leaves forms out).

import { redact } from "../util/redact";
import { ghError, isGhError, type GhClient } from "./gh";
import { issueDetailOf, issueSummaryOf } from "./parse";
import { commentChange, issueFields, mutate, outText, react } from "./prs";
import { ISSUE_DETAIL, ISSUE_ID, ISSUE_LIST, ISSUE_TEMPLATES, ISSUE_TIMELINE_PAGE, COUNT } from "./queries";
import { scopedQuery } from "./search";
import type { GhIssueAction, GhIssueDetail, GhIssueFormField, GhIssueForms, GhIssueListPage, GhIssueTemplate, GhListOptions, GhNewIssue, GhTarget } from "./types";

const MORE_PAGES = 4;
const split = (repo: string) => {
    const [owner, name] = repo.split("/");
    return { owner: owner!, name: name! };
};
const notFound = (t: GhTarget, n: number) => `#${n} isn't in ${t.repo}, or you can't see it.`;

export async function listIssues(gh: GhClient, t: GhTarget, query: string, o: GhListOptions = {}): Promise<GhIssueListPage> {
    const q = scopedQuery(t.repo, "issue", query);
    const limit = Math.max(0, Math.min(100, o.limit ?? 50));
    if (!limit) {
        const d = await gh.graphql(COUNT, { q }, { signal: t.signal });
        return { repo: t.repo, query: q, total: Number(d?.search?.issueCount) || 0, items: [], fetchedAt: Date.now(), ...(gh.rate() ? { rate: gh.rate() } : {}) };
    }
    const d = await gh.graphql(ISSUE_LIST, { q, first: limit, after: o.after ?? null }, { signal: t.signal });
    const items = (d?.search?.nodes ?? []).map(issueSummaryOf).filter((x: unknown): x is NonNullable<ReturnType<typeof issueSummaryOf>> => Boolean(x));
    const page = d?.search?.pageInfo;
    return {
        repo: t.repo,
        query: q,
        total: Number(d?.search?.issueCount) || 0,
        items,
        ...(page?.hasNextPage && page.endCursor ? { after: String(page.endCursor) } : {}),
        fetchedAt: Date.now(),
        ...(gh.rate() ? { rate: gh.rate() } : {}),
    };
}

export async function readIssue(gh: GhClient, t: GhTarget, number: number): Promise<GhIssueDetail> {
    const vars = { ...split(t.repo), number };
    const opts = { signal: t.signal, notFound: notFound(t, number) };
    const d = await gh.graphql(ISSUE_DETAIL, vars, opts);
    const repo = d?.repository;
    if (repo && repo.hasIssuesEnabled === false) throw ghError("not_allowed", "Issues are turned off for this repository.");
    const issue = repo?.issue;
    if (!issue) throw ghError("not_found", notFound(t, number));
    const timeline: any[] = [...(issue.timelineItems?.nodes ?? [])];
    let page = issue.timelineItems?.pageInfo;
    for (let i = 0; i < MORE_PAGES && page?.hasPreviousPage && page.startCursor; i++) {
        const p = (await gh.graphql(ISSUE_TIMELINE_PAGE, { ...vars, before: page.startCursor }, opts))?.repository?.issue?.timelineItems;
        timeline.unshift(...(p?.nodes ?? []));
        page = p?.pageInfo;
    }
    const detail = issueDetailOf(t.repo, d, { timeline: timeline.filter(Boolean), timelineMore: Boolean(page?.hasPreviousPage) });
    if (gh.rate()) detail.rate = gh.rate();
    return detail;
}

async function issueId(gh: GhClient, t: GhTarget, number: number): Promise<string> {
    const d = await gh.graphql(ISSUE_ID, { ...split(t.repo), number }, { signal: t.signal, notFound: notFound(t, number) });
    const id = d?.repository?.issue?.id;
    if (!id) throw ghError("not_found", notFound(t, number));
    return id;
}

/** Opens an issue (REST: labels, assignees and the milestone by name and number). Its number. */
export async function createIssue(gh: GhClient, t: GhTarget, input: GhNewIssue): Promise<number> {
    if (!input || typeof input.title !== "string" || !input.title.trim() || input.title.length > 256) throw ghError("invalid", "Enter a title (up to 256 characters).");
    const list = (l: unknown, what: string) => {
        if (l === undefined) return undefined;
        if (!Array.isArray(l) || l.some((x) => typeof x !== "string" || !x.trim() || x.length > 100)) throw ghError("invalid", `Those aren't ${what}.`);
        return l as string[];
    };
    const labels = list(input.labels, "labels");
    const assignees = list(input.assignees, "logins");
    if (input.milestone !== undefined && !(Number.isSafeInteger(input.milestone) && input.milestone > 0)) throw ghError("invalid", "That isn't a milestone.");
    const r = await gh.rest("POST", `repos/${t.repo}/issues`, {
        signal: t.signal,
        body: {
            title: redact(input.title),
            ...(input.body ? { body: outText(input.body, "The description") } : {}),
            ...(labels?.length ? { labels } : {}),
            ...(assignees?.length ? { assignees } : {}),
            ...(input.milestone ? { milestone: input.milestone } : {}),
        },
    });
    if (!Number.isSafeInteger(r?.number)) throw ghError("gh", "GitHub didn't say which issue it opened.");
    return r.number;
}

const REASON = { completed: "COMPLETED", not_planned: "NOT_PLANNED", duplicate: "DUPLICATE" } as const;

export async function issueAct(gh: GhClient, t: GhTarget, number: number, a: GhIssueAction): Promise<void> {
    if (!a || typeof a !== "object" || typeof (a as { kind?: unknown }).kind !== "string") throw ghError("invalid", "That isn't an action.");
    switch (a.kind) {
        case "comment":
            await mutate(gh, t, "addComment", { subjectId: await issueId(gh, t, number), body: outText(a.body, "The comment") });
            return;
        case "editComment":
            return commentChange(gh, t, a.id, a.body ?? "");
        case "deleteComment":
            return commentChange(gh, t, a.id);
        case "edit": {
            const input: Record<string, unknown> = { id: await issueId(gh, t, number) };
            if (a.title !== undefined) {
                if (!a.title.trim() || a.title.length > 256) throw ghError("invalid", "Enter a title (up to 256 characters).");
                input.title = redact(a.title);
            }
            if (a.body !== undefined) input.body = outText(a.body, "The description");
            await mutate(gh, t, "updateIssue", input);
            return;
        }
        case "state": {
            const id = await issueId(gh, t, number);
            if (a.open) {
                await mutate(gh, t, "reopenIssue", { issueId: id });
                return;
            }
            const reason = REASON[a.reason ?? "completed"];
            if (!reason) throw ghError("invalid", "That isn't a reason to close.");
            const input: Record<string, unknown> = { issueId: id, stateReason: reason };
            if (a.reason === "duplicate") {
                if (!Number.isSafeInteger(a.duplicateOf) || a.duplicateOf! < 1 || a.duplicateOf === number) throw ghError("invalid", "Say which issue it duplicates.");
                input.duplicateIssueId = await issueId(gh, t, a.duplicateOf!);
            }
            await mutate(gh, t, "closeIssue", input);
            return;
        }
        case "labels":
        case "assignees":
        case "milestone":
            return issueFields(gh, t, number, a);
        case "react":
            return react(gh, t, a.subject, a.content, a.on);
        default:
            throw ghError("invalid", "That isn't an action.");
    }
}

// ---------------------------------------------------------------------------
// Templates

const strOf = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : typeof v === "number" ? String(v) : undefined);
const listOf = (v: unknown): string[] | undefined => {
    if (Array.isArray(v)) return v.map((x) => strOf(x)).filter((x): x is string => Boolean(x?.trim()));
    if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean);
    return undefined;
};

/** A form's fields as GitHub's schema has them (body: type, id, attributes, validations). */
export function formFields(body: unknown): GhIssueFormField[] {
    if (!Array.isArray(body)) return [];
    const out: GhIssueFormField[] = [];
    for (const f of body) {
        const type = f?.type;
        if (!["markdown", "input", "textarea", "dropdown", "checkboxes"].includes(type)) continue;
        const at = f.attributes ?? {};
        const field: GhIssueFormField = { type };
        if (strOf(f.id)) field.id = strOf(f.id);
        if (type === "markdown") {
            if (strOf(at.value)) field.label = strOf(at.value);
            out.push(field);
            continue;
        }
        if (strOf(at.label)) field.label = strOf(at.label);
        if (strOf(at.description)) field.description = strOf(at.description);
        if (strOf(at.placeholder)) field.placeholder = strOf(at.placeholder);
        if (strOf(at.value)) field.value = strOf(at.value);
        if (strOf(at.render)) field.render = strOf(at.render);
        if (at.multiple === true) field.multiple = true;
        if (type === "dropdown") field.options = listOf(at.options) ?? [];
        if (type === "checkboxes") field.options = (Array.isArray(at.options) ? at.options : []).map((o: any) => strOf(o?.label) ?? strOf(o)).filter((x: string | undefined): x is string => Boolean(x));
        const required = f.validations?.required === true || (type === "checkboxes" && Array.isArray(at.options) && at.options.some((o: any) => o?.required === true));
        if (required) field.required = true;
        out.push(field);
    }
    return out;
}

const decode = (v: any): string | undefined => (typeof v?.content === "string" && v.encoding === "base64" ? Buffer.from(v.content, "base64").toString("utf-8") : undefined);

export async function issueTemplates(gh: GhClient, t: GhTarget): Promise<GhIssueForms> {
    const [d, listed] = await Promise.all([
        gh.graphql(ISSUE_TEMPLATES, split(t.repo), { signal: t.signal }),
        gh.rest<any[]>("GET", `repos/${t.repo}/contents/.github/ISSUE_TEMPLATE`, { signal: t.signal }).catch((e) => {
            if (isGhError(e) && e.code === "not_found") return [];
            throw e;
        }),
    ]);
    const templates: GhIssueTemplate[] = [];
    for (const x of d?.repository?.issueTemplates ?? []) {
        if (!x?.name) continue;
        templates.push({
            kind: "markdown",
            file: String(x.filename ?? ""),
            name: String(x.name),
            ...(x.about ? { about: String(x.about) } : {}),
            ...(x.title ? { title: String(x.title) } : {}),
            ...(x.body ? { body: String(x.body) } : {}),
            ...((x.labels?.nodes ?? []).length ? { labels: x.labels.nodes.map((l: any) => String(l.name)) } : {}),
            ...((x.assignees?.nodes ?? []).length ? { assignees: x.assignees.nodes.map((u: any) => String(u.login)) } : {}),
        });
    }
    let blank = d?.repository?.isBlankIssuesEnabled !== false;
    const links: GhIssueForms["links"] = [];
    const files = (Array.isArray(listed) ? listed : []).filter((f) => f?.type === "file" && typeof f.name === "string" && /\.ya?ml$/i.test(f.name)).slice(0, 30);
    const read = await Promise.all(
        files.map((f) =>
            gh
                .rest("GET", `repos/${t.repo}/contents/.github/ISSUE_TEMPLATE/${encodeURIComponent(f.name)}`, { signal: t.signal })
                .then((v) => ({ name: String(f.name), text: decode(v) }))
                .catch(() => ({ name: String(f.name), text: undefined })),
        ),
    );
    for (const { name, text } of read) {
        if (text === undefined) continue;
        let y: any;
        try {
            y = Bun.YAML.parse(text);
        } catch {
            continue; // GitHub doesn't offer a form it can't read either
        }
        if (/^config\.ya?ml$/i.test(name)) {
            if (y?.blank_issues_enabled === false) blank = false;
            for (const l of Array.isArray(y?.contact_links) ? y.contact_links : []) {
                if (strOf(l?.name) && /^https?:\/\//i.test(strOf(l?.url) ?? "")) links.push({ name: strOf(l.name)!, url: strOf(l.url)!, ...(strOf(l.about) ? { about: strOf(l.about) } : {}) });
            }
            continue;
        }
        if (!strOf(y?.name) || !Array.isArray(y?.body)) continue;
        templates.push({
            kind: "form",
            file: name,
            name: strOf(y.name)!,
            ...(strOf(y.description) ? { about: strOf(y.description) } : {}),
            ...(strOf(y.title) ? { title: strOf(y.title) } : {}),
            fields: formFields(y.body),
            ...(listOf(y.labels)?.length ? { labels: listOf(y.labels) } : {}),
            ...(listOf(y.assignees)?.length ? { assignees: listOf(y.assignees) } : {}),
        });
    }
    return { templates, blank, links };
}
