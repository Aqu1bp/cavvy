// What the app and the agent's tools do on GitHub as the person signed in: comments, reviews, reviewers, labels, a pull
// request's title and base, merging it now or once its checks pass. Whatever depends on the code names the commit that
// was looked at, so one pushed since refuses it rather than being approved or merged unseen.
import { ghError, ghFail, type Github } from "./api";
import { pullState } from "./read";
import type { Wire } from "../util/wire";
import type { GhActed, GhAction, GhDraftComment, GhMergeMethod } from "./types";

const MAX_BODY = 65_536;
const MOVED = "New commits were pushed since you looked. Check them, then try again.";
const METHODS: readonly GhMergeMethod[] = ["squash", "merge", "rebase"];

function words(v: unknown, what: string, empty = false): string {
    if (typeof v !== "string" || v.includes("\0")) throw ghFail(`${what} must be text.`, "invalid");
    if (!empty && !v.trim()) throw ghFail(`Write the ${what.toLowerCase()} first.`, "invalid");
    if (v.length > MAX_BODY) throw ghFail(`${what} is too long for GitHub (65,536 characters at most).`, "invalid");
    return v;
}
/** Text put in place of what's there. It was read with its secrets hidden: saved like that, the hiding would replace them. */
function instead(v: unknown, what: string, empty = false): string {
    const s = words(v, what, empty);
    if (/\[REDACTED [^\]\n]{1,300}\]/.test(s)) throw ghFail(`${what} hides a secret here, and saving would replace it. Edit it on GitHub.`, "invalid");
    return s;
}
const method = (v: unknown): GhMergeMethod => {
    const m = METHODS.find((x) => x === v);
    if (!m) throw ghFail("Choose how to merge it.", "invalid");
    return m;
};
const oid = (v: unknown) => {
    if (typeof v !== "string" || !/^[0-9a-f]{40,64}$/.test(v)) throw ghFail("The commit looked at is missing.", "invalid");
    return v;
};
const id = (v: unknown) => {
    if (typeof v !== "string" || !/^[A-Za-z0-9_=+/-]{4,200}$/.test(v)) throw ghFail("That isn't on GitHub.", "invalid");
    return v;
};
const names = (v: unknown, most = 50): string[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > most || v.some((x) => typeof x !== "string" || !x || x.length > 200)) throw ghFail("Names must be a list of text.", "invalid");
    return v as string[];
};
const branch = (v: unknown) => {
    if (typeof v !== "string" || !v || v.length > 300 || /[\x00-\x20\x7f~^:?*[\\]/.test(v)) throw ghFail("Invalid branch name.", "invalid");
    return v;
};
const isWhole = (v: unknown): v is number => Number.isSafeInteger(v);
/** A yes or no, no when it's left out. Text that says "false" isn't one, and must not be read as a yes. */
const yes = (v: unknown): boolean => {
    if (v === undefined || v === null) return false;
    if (typeof v !== "boolean") throw ghFail("Expected yes or no.", "invalid");
    return v;
};
const path = (s: string) => s.split("/").map(encodeURIComponent).join("/");

const sameBase = (now: unknown, was: unknown) => {
    if (now !== was) throw ghFail(`It merges into ${String(now)} now, not ${String(was)}. Check it, then try again.`, "stale");
};
/** The numbers of every open pull request into a branch. */
async function stackedOn(gh: Github, head: string): Promise<{ number: number }[]> {
    const all: { number: number }[] = [];
    for (let page = 1; ; page++) {
        const got = await gh.rest<any[]>("GET", `pulls?state=open&base=${encodeURIComponent(head)}&per_page=100&page=${page}`);
        if (!Array.isArray(got)) throw ghFail("Couldn't read GitHub's answer. Try again.");
        all.push(...got);
        if (got.length < 100) return all;
    }
}

/** Merge one, then move what was stacked on it to its base, then delete its branch when asked. */
async function merge(gh: Github, number: number, a: Wire<Extract<GhAction, { do: "merge" }>>): Promise<GhActed> {
    const head = oid(a.head);
    const how = method(a.method);
    const [admin, deleteBranch] = [yes(a.admin), yes(a.deleteBranch)];
    const d = await gh.query(
        `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){id deleteBranchOnMerge pullRequest(number:$number){id state isDraft headRefOid headRefName baseRefName isCrossRepository isMergeQueueEnabled}}}`, { number });
    const pr = d.repository?.pullRequest;
    if (!pr) throw ghFail(`No pull request #${number} in ${gh.repo}.`, "not_found");
    if (pr.state !== "OPEN") throw ghFail(`#${number} is already ${pullState(pr)}.`, "refused");
    if (pr.isDraft) throw ghFail(`#${number} is a draft. Mark it ready first.`, "refused");
    if (pr.headRefOid !== head) throw ghFail(MOVED, "stale");
    sameBase(pr.baseRefName, a.base);
    if (pr.isMergeQueueEnabled && !admin) {
        await gh.query(`mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{id}}}`, { id: pr.id, head }, true);
        return { queued: true, ...(deleteBranch ? { note: `The branch ${pr.headRefName} stays: it merges later.` } : {}) };
    }
    await gh.rest("PUT", `pulls/${number}/merge`, { sha: head, merge_method: how });
    const out: GhActed = { merged: true };
    if (pr.isCrossRepository || (!deleteBranch && !d.repository.deleteBranchOnMerge)) return out;
    // GitHub closes a pull request whose base goes away before it's moved: moved first, then the branch deleted.
    const notes: string[] = [];
    const open = await stackedOn(gh, pr.headRefName).catch(() => undefined);
    if (!open) return { ...out, note: `Kept the branch ${pr.headRefName}: couldn't check what's stacked on it.` };
    const moved: number[] = [];
    for (const child of open) {
        await gh.rest("PATCH", `pulls/${child.number}`, { base: pr.baseRefName }).then(() => moved.push(child.number), () => notes.push(`#${child.number} still merges into ${pr.headRefName}.`));
    }
    if (moved.length) out.moved = moved;
    if (deleteBranch && !notes.length) {
        // Pushed to since it was merged: those commits are nowhere else.
        const now = await gh.rest("GET", `git/ref/heads/${path(pr.headRefName)}`).catch((e) => (e?.code === "not_found" ? "gone" : undefined));
        if (now === "gone") return out;
        if (now?.object?.sha !== head) return { ...out, note: now?.object?.sha ? `Kept the branch ${pr.headRefName}: it has new commits.` : `Couldn't delete the branch ${pr.headRefName}.` };
        // Only from that commit (to none): one pushed this very moment refuses it, as REST's delete wouldn't.
        await gh.query(`mutation($repo:ID!,$name:GitRefname!,$head:GitObjectID!,$none:GitObjectID!){updateRefs(input:{repositoryId:$repo,refUpdates:[{name:$name,beforeOid:$head,afterOid:$none}]}){clientMutationId}}`,
            { repo: d.repository.id, name: `refs/heads/${pr.headRefName}`, head, none: "0".repeat(40) }, true).catch(() => notes.push(`Couldn't delete the branch ${pr.headRefName}.`));
    }
    return notes.length ? { ...out, note: notes.join(" ") } : out;
}

/** GraphQL's id of a pull request or issue, and what it takes to act on it. */
async function target(gh: Github, number: number) {
    const d = await gh.query(`query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issueOrPullRequest(number:$number){__typename ... on PullRequest{id headRefOid baseRefName} ... on Issue{id}}}}`, { number });
    const v = d.repository?.issueOrPullRequest;
    if (!v) throw ghFail(`No #${number} in ${gh.repo}.`, "not_found");
    return v as { __typename: "PullRequest" | "Issue"; id: string; headRefOid?: string; baseRefName?: string };
}

export async function actOnGithub(gh: Github, number: number, a: Wire<GhAction>): Promise<GhActed> {
    if (!Number.isSafeInteger(number) || number <= 0) throw ghFail("Which pull request or issue?", "invalid");
    switch (a.do) {
        case "comment":
            await gh.rest("POST", `issues/${number}/comments`, { body: words(a.body, "Comment") });
            return {};
        case "edit-comment":
            await gh.query(
                yes(a.review)
                    ? `mutation($id:ID!,$body:String!){updatePullRequestReviewComment(input:{pullRequestReviewCommentId:$id,body:$body}){clientMutationId}}`
                    : `mutation($id:ID!,$body:String!){updateIssueComment(input:{id:$id,body:$body}){clientMutationId}}`,
                { id: id(a.comment), body: instead(a.body, "Comment") }, true);
            return {};
        case "delete-comment":
            await gh.query(yes(a.review) ? `mutation($id:ID!){deletePullRequestReviewComment(input:{id:$id}){clientMutationId}}` : `mutation($id:ID!){deleteIssueComment(input:{id:$id}){clientMutationId}}`, { id: id(a.comment) }, true);
            return {};
        case "reply":
            if (!Number.isSafeInteger(a.comment)) throw ghFail("Reply to which comment?", "invalid");
            await gh.rest("POST", `pulls/${number}/comments/${a.comment}/replies`, { body: words(a.body, "Reply") });
            return {};
        case "resolve":
            await gh.query(yes(a.resolved) ? `mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){clientMutationId}}` : `mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){clientMutationId}}`, { id: id(a.thread) }, true);
            return {};
        case "review": {
            const comments = Array.isArray(a.comments) ? (a.comments as unknown[]) : [];
            if (comments.length > 200) throw ghFail("A review takes 200 comments at most.", "invalid");
            const event = a.verdict === "approve" ? "APPROVE" : a.verdict === "changes" ? "REQUEST_CHANGES" : a.verdict === "comment" ? "COMMENT" : undefined;
            if (!event) throw ghFail("Choose a verdict.", "invalid");
            const body = words(a.body ?? "", "Review", true);
            if (a.verdict === "comment" && !body.trim() && !comments.length) throw ghFail("Write the review first.", "invalid");
            // GitHub refuses a request for changes that doesn't say which.
            if (a.verdict === "changes" && !body.trim() && !comments.length) throw ghFail("Say what to change.", "invalid");
            const side = (s: unknown) => (s === "old" ? "LEFT" : "RIGHT");
            const list = comments.map((sent) => {
                const c = (sent ?? {}) as Wire<GhDraftComment>;
                if (typeof c.path !== "string" || !isWhole(c.line)) throw ghFail("A comment has lost its line.", "invalid");
                return { path: c.path, line: c.line, side: side(c.side), body: words(c.body, "Comment"), ...(isWhole(c.startLine) && c.startLine < c.line ? { start_line: c.startLine, start_side: side(c.side) } : {}) };
            });
            const head = oid(a.head);
            if ((await target(gh, number)).headRefOid !== head) throw ghFail(MOVED, "stale");
            await gh.rest("POST", `pulls/${number}/reviews`, { commit_id: head, event, ...(body.trim() ? { body } : {}), comments: list }).catch((e) => {
                if (/pending review/i.test(String(e?.message))) throw ghFail("You have an unfinished review on GitHub. Submit or discard it there first.", "refused");
                throw e;
            });
            return {};
        }
        case "reviewers": {
            // A team is asked by its slug, after "team/".
            const split = (list: string[]) => ({ reviewers: list.filter((n) => !n.startsWith("team/")), team_reviewers: list.filter((n) => n.startsWith("team/")).map((n) => n.slice(5)) });
            const [add, remove] = [names(a.add), names(a.remove)];
            if (add.length) await gh.rest("POST", `pulls/${number}/requested_reviewers`, split(add));
            if (remove.length) await gh.rest("DELETE", `pulls/${number}/requested_reviewers`, split(remove));
            return {};
        }
        case "labels": {
            const [add, remove] = [names(a.add), names(a.remove)];
            if (add.length) await gh.rest("POST", `issues/${number}/labels`, { labels: add });
            for (const l of remove) await gh.rest("DELETE", `issues/${number}/labels/${encodeURIComponent(l)}`);
            return {};
        }
        case "assignees": {
            const [add, remove] = [names(a.add, 10), names(a.remove, 10)];
            if (add.length) await gh.rest("POST", `issues/${number}/assignees`, { assignees: add });
            if (remove.length) await gh.rest("DELETE", `issues/${number}/assignees`, { assignees: remove });
            return {};
        }
        case "edit": {
            const patch: Record<string, string> = {};
            if (a.title !== undefined) {
                patch.title = instead(a.title, "Title").trim();
                if (patch.title.length > 256) throw ghFail("Keep the title under 256 characters.", "invalid");
            }
            if (a.body !== undefined) patch.body = instead(a.body, "Description", true);
            if (a.base !== undefined) patch.base = branch(a.base);
            if (!Object.keys(patch).length) return {};
            const t = await target(gh, number);
            if (t.__typename === "Issue" && patch.base) throw ghFail("An issue has no base branch.", "invalid");
            await gh.rest("PATCH", `${t.__typename === "Issue" ? "issues" : "pulls"}/${number}`, patch);
            return {};
        }
        case "ready": {
            const ready = yes(a.ready);
            const t = await target(gh, number);
            await gh.query(ready ? `mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){clientMutationId}}` : `mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){clientMutationId}}`, { id: t.id }, true);
            return {};
        }
        case "state":
            // The issues API takes a pull request's number too.
            await gh.rest("PATCH", `issues/${number}`, yes(a.open) ? { state: "open" } : { state: "closed", ...(a.dropped === undefined ? {} : { state_reason: yes(a.dropped) ? "not_planned" : "completed" }) });
            return {};
        case "merge":
            return merge(gh, number, a);
        case "auto-merge": {
            const t = await target(gh, number);
            if (!a.method) {
                await gh.query(`mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){clientMutationId}}`, { id: t.id }, true);
                return {};
            }
            const how = method(a.method);
            sameBase(t.baseRefName, a.base);
            await gh.query(`mutation($id:ID!,$method:PullRequestMergeMethod!,$head:GitObjectID!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$method,expectedHeadOid:$head}){clientMutationId}}`, { id: t.id, method: how.toUpperCase(), head: oid(a.head) }, true);
            return {};
        }
        case "update-branch": {
            const head = oid(a.head);
            sameBase((await target(gh, number)).baseRefName, a.base);
            await gh.rest("PUT", `pulls/${number}/update-branch`, { expected_head_sha: head });
            return {};
        }
        case "viewed": {
            if (typeof a.path !== "string" || !a.path) throw ghFail("Which file?", "invalid");
            const head = oid(a.head);
            const viewed = yes(a.viewed);
            const t = await target(gh, number);
            // GitHub marks the newest one, seen or not.
            if (viewed && t.headRefOid !== head) throw ghFail(MOVED, "stale");
            await gh.query(viewed ? `mutation($id:ID!,$path:String!){markFileAsViewed(input:{pullRequestId:$id,path:$path}){clientMutationId}}` : `mutation($id:ID!,$path:String!){unmarkFileAsViewed(input:{pullRequestId:$id,path:$path}){clientMutationId}}`, { id: t.id, path: a.path }, true);
            return {};
        }
        case "rerun":
            if ((typeof a.run !== "string" && typeof a.run !== "number") || !/^\d{1,20}$/.test(String(a.run))) throw ghFail("Those checks can't be run again here.", "invalid");
            await gh.rest("POST", `actions/runs/${a.run}/rerun-failed-jobs`);
            return {};
        default:
            throw ghFail("Unknown action.", "invalid");
    }
}

export async function createIssue(gh: Github, o: Wire<{ title: string; body?: string; labels?: string[]; assignees?: string[] }>): Promise<{ number: number; url: string }> {
    const [labels, assignees] = [names(o.labels), names(o.assignees, 10)];
    const v = await gh.rest("POST", "issues", { title: words(o.title, "Title").trim(), body: words(o.body ?? "", "Description", true), ...(labels.length ? { labels } : {}), ...(assignees.length ? { assignees } : {}) });
    if (!Number.isSafeInteger(v?.number)) throw ghError({ out: "", err: "" });
    return { number: v.number, url: `https://github.com/${gh.repo}/issues/${v.number}` };
}
