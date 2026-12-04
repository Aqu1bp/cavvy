// Sample GitHub data for the page, made in the window: `?github=demo` in the address (bun run gui:demo prints the
// link) answers every github.* call from here, so each screen and state can be looked at, and screenshots taken,
// without a GitHub account or a server that knows GitHub. A chunk of its own: nothing loads it otherwise.
//
// What's in it (acme/platform, signed in as dana):
//   #128  ready to merge, approved: a long conversation (threads resolved, outdated and in a pending review),
//         eight files, checks (one optional failure, with a log), a guide to write
//   #131 draft · #127 conflicts · #126 behind (GitHub's copy of the diff: untrusted) · #125 changes requested
//   #124 review required · #123 required checks failing · #122 required checks pending · #121 auto-merge on
//   #120 checking · #119 blocked, with the administrator's merge · #118 a fork's, locked, no right to merge
//   #117 in the merge queue · #111 ← #112 ← #113 a stack · #115 on a base that's merged · #110 merged · #109 closed
//   #140  320 files, one of them a large diff, one binary
//   issues #45–#52, with templates (a form, a Markdown one, a link)
// To see what isn't a state of the data: a comment or a title with "fail" in it is refused; a comment saying
// "push" makes two commits arrive, "behind" or "limit" makes keeping the pull request up to date fail (the next
// thing done to it puts that right); a search with an unbalanced quote is refused, one for "unreachable" can't reach
// GitHub; "lots" matches 2,345; a merge whose commit message has "keep" in it leaves its branch undeleted.
// `?github=demo:<what>` opens on a failure instead: signed-out, no-gh, sso, not-git, not-github, archived,
// issues-off, rate, offline, read-only, no-model (until a comment says "model"); and where nothing can be read at all: unreachable, limit, gone.

import type {
    DiffHunk,
    DiffLine,
    GhActor,
    GhCheck,
    GhCheckLog,
    GhComment,
    GhContext,
    GhGuide,
    GhGuideState,
    GhGuideStop,
    GhIssueAction,
    GhIssueDetail,
    GhIssueForms,
    GhIssueSummary,
    GhLabel,
    GhMergeBlocker,
    GhMilestone,
    GhNewIssue,
    GhPrAction,
    GhPrCommit,
    GhPrDetail,
    GhPrDiff,
    GhPrFile,
    GhPrSummary,
    GhReaction,
    GhReactionContent,
    GhReviewer,
    GhSavedView,
    GhSignIn,
    GhStack,
    GhThread,
    GhTimelineItem,
    GhViewedState,
    ServerEvent,
} from "@shared/protocol";
import { BUILTIN_VIEWS } from "../../../src/github/types";

const REPO = "acme/platform";
const ME = "dana";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const t0 = Date.now();
const ago = (ms: number) => t0 - ms;
const sha = (seed: string) => {
    let h = 2166136261;
    let out = "";
    for (let r = 0; r < 5; r++) {
        for (const ch of seed + r) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
        out += (h >>> 0).toString(16).padStart(8, "0");
    }
    return out;
};
/**
 * A refusal, as the page reads one (state/github.ts failureOf): its code, and the words for the user. A plain object,
 * not the connection's own error class: this chunk takes nothing from the window's startup code.
 */
const refusal = (message: string, code = "gh", more?: { url?: string; retryAt?: number }) => ({ message, code, ...more });
const refuse = (message: string, code = "gh", more?: { url?: string; retryAt?: number }): never => {
    throw refusal(message, code, more);
};
/** As long as a read of GitHub takes, near enough to see what waiting looks like. */
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const LABELS: GhLabel[] = [
    { name: "bug", color: "d73a4a", description: "Something isn't working" },
    { name: "enhancement", color: "a2eeef", description: "New feature or request" },
    { name: "auth", color: "5319e7", description: "Sign-in and sessions" },
    { name: "billing", color: "fbca04", description: "Invoices and plans" },
    { name: "infra", color: "0e8a16", description: "Deploys and CI" },
    { name: "good first issue", color: "7057ff", description: "Good for newcomers" },
    { name: "needs design", color: "e99695" },
    { name: "dependencies", color: "0366d6", description: "Updates a dependency" },
];
const label = (name: string) => LABELS.find((l) => l.name === name)!;
const PEOPLE: GhActor[] = [
    { login: "kim", kind: "user", name: "Kim Okafor" },
    { login: "dana", kind: "user", name: "Dana Reyes" },
    { login: "sam-w", kind: "user", name: "Sam Whitfield" },
    { login: "priya", kind: "user", name: "Priya Nair" },
    { login: "tomas", kind: "user", name: "Tomás Leal" },
    { login: "acme/platform-reviewers", kind: "team", name: "Platform reviewers" },
    { login: "acme/security", kind: "team", name: "Security" },
    { login: "renovate[bot]", kind: "bot" },
];
const person = (login: string) => PEOPLE.find((p) => p.login === login) ?? { login, kind: "user" as const };
const MILESTONES: GhMilestone[] = [
    { number: 3, title: "1.8", dueOn: t0 + 12 * DAY, state: "open" },
    { number: 4, title: "1.9", state: "open" },
    { number: 2, title: "1.7", dueOn: ago(20 * DAY), state: "closed" },
];

// ---------------------------------------------------------------------------
// Diffs, made from a file's lines and what changed in them

interface Edit {
    /** The first old line replaced (1-based); with `del` 0, the line it's put before. */
    at: number;
    del: number;
    add: string[];
}
interface DemoFile {
    path: string;
    from?: string;
    status: "added" | "modified" | "deleted";
    old: string[];
    edits: Edit[];
    note?: string;
    viewed?: GhViewedState;
}

/** A file's hunks: `context` lines around each change (undefined: every line, as `full` asks). */
function hunksOf(old: string[], edits: Edit[], context: number | undefined): { hunks: DiffHunk[]; added: number; removed: number; lines: number } {
    const all: DiffLine[] = [];
    let a = 1;
    let b = 1;
    let added = 0;
    let removed = 0;
    const sorted = [...edits].sort((x, y) => x.at - y.at);
    for (const e of sorted) {
        while (a < e.at) all.push({ t: "ctx", text: old[a - 1] ?? "", a: a++, b: b++ });
        for (let i = 0; i < e.del; i++) (all.push({ t: "del", text: old[a - 1] ?? "", a: a++ }), removed++);
        for (const text of e.add) (all.push({ t: "add", text, b: b++ }), added++);
    }
    while (a <= old.length) all.push({ t: "ctx", text: old[a - 1]!, a: a++, b: b++ });
    const lines = b - 1;
    const make = (ls: DiffLine[]): DiffHunk => {
        const olds = ls.filter((l) => l.t !== "add");
        const news = ls.filter((l) => l.t !== "del");
        return { oldStart: olds[0]?.a ?? 0, oldLines: olds.length, newStart: news[0]?.b ?? 0, newLines: news.length, lines: ls };
    };
    if (context === undefined) return { hunks: all.length ? [make(all)] : [], added, removed, lines };
    const keep = new Array<boolean>(all.length).fill(false);
    all.forEach((l, i) => {
        if (l.t === "ctx") return;
        for (let k = Math.max(0, i - context); k <= Math.min(all.length - 1, i + context); k++) keep[k] = true;
    });
    const hunks: DiffHunk[] = [];
    let run: DiffLine[] = [];
    all.forEach((l, i) => {
        if (keep[i]) run.push(l);
        else if (run.length) (hunks.push(make(run)), (run = []));
    });
    if (run.length) hunks.push(make(run));
    return { hunks, added, removed, lines };
}

const code = (text: string) => text.replace(/^\n/, "").replace(/\n\s*$/, "").split("\n");

const SAML = code(`
import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { audit } from "../audit/log";
import { config } from "../config";
import { sessions } from "./sessions";
import { findUserByEmail, type User } from "../users/store";

export interface Assertion {
    issuer: string;
    subject: string;
    email: string;
    notOnOrAfter: number;
    audience: string;
}

const CLOCK_SKEW_MS = 30_000;

/** The identity provider's answer, checked: who signed in, or why it's refused. */
export function verifyAssertion(a: Assertion, now = Date.now()): { ok: true } | { ok: false; reason: string } {
    if (a.issuer !== config.saml.issuer) return { ok: false, reason: "issuer" };
    if (a.audience !== config.saml.audience) return { ok: false, reason: "audience" };
    if (a.notOnOrAfter + CLOCK_SKEW_MS < now) return { ok: false, reason: "expired" };
    return { ok: true };
}

export async function handleCallback(req: Request, res: Response) {
    const assertion = req.body.assertion as Assertion;
    const checked = verifyAssertion(assertion);
    if (!checked.ok) {
        audit("saml.refused", { reason: checked.reason });
        return res.status(401).json({ error: "sign-in refused" });
    }
    const user = await findUserByEmail(assertion.email);
    if (!user) return res.status(403).json({ error: "no account" });
    const session = await sessions.create(user.id, { via: "saml" });
    res.cookie("sid", session.id, { httpOnly: true, secure: true, sameSite: "lax" });
    res.redirect(relayTarget(req.body.RelayState));
}

/** Where to go after signing in: only a path of ours, never another site's. */
export function relayTarget(state: unknown): string {
    if (typeof state !== "string" || !state.startsWith("/") || state.startsWith("//")) return "/";
    return state;
}

export function fingerprint(cert: string): string {
    return createHash("sha256").update(cert).digest("hex");
}

export function sameFingerprint(a: string, b: string): boolean {
    const x = Buffer.from(a, "hex");
    const y = Buffer.from(b, "hex");
    return x.length === y.length && timingSafeEqual(x, y);
}
`);

const SESSIONS = code(`
import { randomBytes } from "node:crypto";
import { db } from "../db";

export interface Session {
    id: string;
    userId: string;
    createdAt: number;
    expiresAt: number;
}

const TTL_MS = 12 * 60 * 60 * 1000;

export const sessions = {
    async create(userId: string): Promise<Session> {
        const session: Session = { id: randomBytes(24).toString("hex"), userId, createdAt: Date.now(), expiresAt: Date.now() + TTL_MS };
        await db.insert("sessions", session);
        return session;
    },
    async find(id: string): Promise<Session | undefined> {
        const s = await db.get<Session>("sessions", id);
        if (!s || s.expiresAt < Date.now()) return undefined;
        return s;
    },
    async revoke(id: string): Promise<void> {
        await db.delete("sessions", id);
    },
};
`);

const ROUTES = code(`
import { Router } from "express";
import { login, logout } from "./password";
import { requireSession } from "./middleware";

export const auth = Router();

auth.post("/login", login);
auth.post("/logout", requireSession, logout);
`);

const CONFIG = code(`
export const config = {
    port: Number(process.env.PORT ?? 3000),
    database: process.env.DATABASE_URL ?? "postgres://localhost/acme",
    session: {
        cookie: "sid",
        secure: process.env.NODE_ENV === "production",
    },
    mail: {
        from: "no-reply@acme.example",
    },
};
`);

const README = code(`
# Acme Platform

The API and the web app behind acme.example.

## Running it

    bun install
    bun run dev

## Signing in

Email and password. Passwords are hashed with argon2id.

## Deploying

Pushes to main deploy to staging; a tag deploys to production.
`);

const TESTS = code(`
import { expect, test } from "bun:test";
import { relayTarget, verifyAssertion } from "../src/auth/saml";

const base = { issuer: "https://idp.acme.example", subject: "u1", email: "kim@acme.example", notOnOrAfter: Date.now() + 60_000, audience: "acme-platform" };

test("an assertion from our identity provider signs in", () => {
    expect(verifyAssertion(base)).toEqual({ ok: true });
});

test("another issuer's is refused", () => {
    expect(verifyAssertion({ ...base, issuer: "https://evil.example" })).toEqual({ ok: false, reason: "issuer" });
});

test("an expired one is refused, past the clock skew", () => {
    expect(verifyAssertion({ ...base, notOnOrAfter: Date.now() - 31_000 })).toEqual({ ok: false, reason: "expired" });
});

test("the relay state is only ever a path of ours", () => {
    expect(relayTarget("/settings")).toBe("/settings");
    expect(relayTarget("https://evil.example")).toBe("/");
    expect(relayTarget("//evil.example")).toBe("/");
});
`);

const LEGACY = code(`
// The old single sign-on shim, from before SAML: a shared secret in a header.
export function legacySso(header: string | undefined): string | undefined {
    if (!header) return undefined;
    const [user, secret] = header.split(":");
    return secret === process.env.SSO_SECRET ? user : undefined;
}
`);

const FILES_128: DemoFile[] = [
    { path: "src/auth/saml.ts", status: "added", old: [], edits: [{ at: 1, del: 0, add: SAML }] },
    {
        path: "src/auth/sessions.ts",
        status: "modified",
        old: SESSIONS,
        edits: [
            { at: 9, del: 0, add: ["    /** How it signed in: a password, or the identity provider. */", '    via: "password" | "saml";'] },
            { at: 15, del: 2, add: ['    async create(userId: string, o: { via: Session["via"] } = { via: "password" }): Promise<Session> {', "        const session: Session = { id: randomBytes(24).toString(\"hex\"), userId, createdAt: Date.now(), expiresAt: Date.now() + TTL_MS, via: o.via };"] },
        ],
    },
    {
        path: "src/auth/routes.ts",
        status: "modified",
        old: ROUTES,
        edits: [
            { at: 3, del: 0, add: ['import { handleCallback } from "./saml";'] },
            { at: 9, del: 0, add: ['auth.post("/saml/callback", handleCallback);'] },
        ],
        viewed: "viewed",
    },
    {
        path: "src/config.ts",
        status: "modified",
        old: CONFIG,
        edits: [{ at: 8, del: 0, add: ["    saml: {", '        issuer: process.env.SAML_ISSUER ?? "https://idp.acme.example",', '        audience: process.env.SAML_AUDIENCE ?? "acme-platform",', "    },"] }],
        viewed: "dismissed",
    },
    { path: "test/saml.test.ts", status: "added", old: [], edits: [{ at: 1, del: 0, add: TESTS }] },
    { path: "README.md", status: "modified", old: README, edits: [{ at: 12, del: 1, add: ["Email and password, or your company's identity provider (SAML).", "Passwords are hashed with argon2id."] }] },
    { path: "src/auth/legacy-sso.ts", status: "deleted", old: LEGACY, edits: [{ at: 1, del: LEGACY.length, add: [] }] },
    { path: "docs/img/saml-flow.png", status: "added", old: [], edits: [], note: "Binary file" },
];

/** A big pull request's files: generated, most of them small. */
function manyFiles(): DemoFile[] {
    const dirs = ["src/api", "src/billing", "src/users", "src/web/components", "src/web/pages", "test/api", "test/billing", "migrations"];
    const out: DemoFile[] = [];
    for (let i = 0; i < 318; i++) {
        const dir = dirs[i % dirs.length]!;
        const name = `${["handler", "model", "view", "schema", "util", "service"][i % 6]}-${String(i).padStart(3, "0")}.ts`;
        const old = Array.from({ length: 24 + (i % 9) }, (_, k) => (k === 0 ? `// ${dir}/${name}` : k % 7 === 0 ? "" : `export const value${k} = ${k * (i + 1)};`));
        out.push({ path: `${dir}/${name}`, status: "modified", old, edits: [{ at: 5 + (i % 6), del: 1, add: [`export const value${5 + (i % 6) - 1} = currency(${i});`, `// moved to integer cents`] }] });
    }
    const big = Array.from({ length: 12 }, (_, k) => `{ "id": ${k}, "cents": ${k * 100} },`);
    out.unshift({ path: "test/fixtures/invoices.json", status: "modified", old: big, edits: [{ at: 2, del: 0, add: Array.from({ length: 40 }, (_, k) => `{ "id": ${1000 + k}, "cents": ${k} },`) }] });
    out.push({ path: "public/brand/logo@2x.png", status: "modified", old: [], edits: [], note: "Binary file" });
    return out;
}

// ---------------------------------------------------------------------------
// Pull requests

type Pr = GhPrDetail & { files: DemoFile[]; viewed: Record<string, GhViewedState>; diffSource?: Pick<GhPrDiff, "source" | "why" | "note">; pushes: number };

const reactions = (list: [GhReactionContent, number, boolean?][] = []): GhReaction[] => list.map(([content, count, viewer]) => ({ content, count, viewer: Boolean(viewer) }));
let nextId = 1000;
const id = (kind: string) => `${kind}_${++nextId}`;

function comment(author: string, body: string, at: number, more: Partial<GhComment> = {}): GhComment {
    return { id: id("C"), author, body, at, url: `https://github.com/${REPO}/pull/128#issuecomment-${nextId}`, canEdit: author === ME, canDelete: author === ME, reactions: [], ...more };
}

function check(name: string, status: GhCheck["status"], more: Partial<GhCheck> = {}): GhCheck {
    const run = more.runId ?? "9001";
    const n = ++nextId;
    const done = status !== "pending";
    return {
        id: more.app && !more.workflow ? `status:${name}` : `run:${n}`,
        name,
        status,
        required: false,
        url: `https://github.com/${REPO}/actions/runs/${run}/job/${n}`,
        workflow: more.app ? undefined : "CI",
        startedAt: more.expected ? undefined : ago(34 * MIN),
        completedAt: done ? ago(34 * MIN) + 40_000 + (n % 7) * 31_000 : undefined,
        hasLog: !more.app,
        runId: more.app ? undefined : run,
        canRerun: !more.app && (status === "failure" || status === "cancelled" || status === "timed-out"),
        ...more,
    };
}

const CI_OK = () => [check("build", "success", { required: true }), check("test (unit)", "success", { required: true }), check("test (e2e)", "success", { required: true }), check("lint", "success"), check("typecheck", "success", { required: true })];

interface Spec {
    n: number;
    title: string;
    author?: string;
    head: string;
    base?: string;
    state?: GhPrDetail["state"];
    blockers?: GhMergeBlocker[];
    status?: GhPrDetail["merge"]["status"];
    checks?: GhCheck[];
    review?: GhPrDetail["review"];
    reviewers?: GhReviewer[];
    labels?: string[];
    updated: number;
    body?: string;
    more?: Partial<GhPrDetail>;
    merge?: Partial<GhPrDetail["merge"]>;
    viewer?: Partial<GhPrDetail["viewer"]>;
    head_?: Partial<GhPrDetail["head"]>;
    files?: DemoFile[];
    diffSource?: Pr["diffSource"];
}

const reviewer = (login: string, state?: GhReviewer["state"], more: Partial<GhReviewer> = {}): GhReviewer => ({ actor: person(login), requested: !state, state, at: state ? ago(3 * HOUR) : undefined, ...more });

const SMALL: DemoFile[] = [FILES_128[1]!, FILES_128[5]!];

function makePr(s: Spec): Pr {
    const author = s.author ?? "kim";
    const files = s.files ?? SMALL;
    const stats = files.map((f) => hunksOf(f.old, f.edits, 3));
    const checks = s.checks ?? CI_OK();
    const groups = { failing: 0, pending: 0 };
    for (const c of checks) {
        if (c.status === "pending") groups.pending++;
        else if (c.status === "failure" || c.status === "timed-out" || c.status === "cancelled" || c.status === "action-required") groups.failing++;
    }
    const state = s.state ?? "open";
    const headSha = sha(`head${s.n}`);
    const title = s.title;
    return {
        id: `PR_${s.n}`,
        repo: REPO,
        number: s.n,
        url: `https://github.com/${REPO}/pull/${s.n}`,
        title,
        body: s.body ?? `What it says on the tin: ${title.toLowerCase()}.`,
        state,
        author,
        createdAt: s.updated - 2 * DAY,
        updatedAt: s.updated,
        ...(state === "merged" ? { mergedAt: s.updated, mergedBy: "kim" } : {}),
        ...(state === "closed" ? { closedAt: s.updated } : {}),
        head: { ref: s.head, sha: headSha, repo: REPO, fork: false, ...s.head_ },
        base: { ref: s.base ?? "main", sha: sha(`base${s.n}`) },
        additions: stats.reduce((n, x) => n + x.added, 0),
        deletions: stats.reduce((n, x) => n + x.removed, 0),
        changedFiles: files.length,
        commits: 3,
        labels: (s.labels ?? []).map(label),
        assignees: [],
        reactions: [],
        closes: [],
        reviewers: s.reviewers ?? [],
        review: s.review,
        viewer: {
            login: ME,
            permission: "write",
            isAuthor: author === ME,
            canComment: true,
            canUpdate: true,
            canMergeAsAdmin: false,
            canEnableAutoMerge: true,
            canDisableAutoMerge: true,
            canUpdateBranch: true,
            // (As GitHub answers for an open pull request, whoever asks: it says who may delete the branch once it's merged.)
            canDeleteHeadRef: false,
            ...s.viewer,
        },
        merge: {
            status: s.status ?? (s.blockers?.length ? "blocked" : "clean"),
            mergeable: s.blockers?.includes("conflicts") ? "conflicting" : s.blockers?.includes("checking") ? "unknown" : "mergeable",
            methods: ["squash", "merge", "rebase"],
            defaultMethod: "squash",
            message: {
                squash: { subject: `${title} (#${s.n})`, body: `* ${title}\n\n* Address review\n\nCo-authored-by: Kim Okafor <kim@acme.example>` },
                merge: { subject: `Merge pull request #${s.n} from acme/${s.head}`, body: title },
            },
            blockers: state === "open" || state === "draft" ? (s.blockers ?? []) : [],
            autoMergeAllowed: true,
            deleteBranchOnMerge: false,
            updateBranchAllowed: true,
            ...s.merge,
        },
        checks: { rollup: groups.failing ? "failing" : groups.pending ? "pending" : checks.length ? "passing" : "none", items: [...checks].sort((a, b) => rank(a) - rank(b)) },
        timeline: [
            { kind: "commits", commits: [{ sha: sha(`c1${s.n}`), subject: title, author, at: s.updated - 2 * DAY }, { sha: sha(`c2${s.n}`), subject: "Address review", author, at: s.updated - DAY }, { sha: headSha, subject: "Fix the build", author, at: s.updated - 2 * HOUR }] },
        ],
        threads: [],
        fetchedAt: Date.now(),
        rate: { remaining: 4870, resetAt: Date.now() + 40 * MIN },
        ...s.more,
        files,
        viewed: Object.fromEntries(files.filter((f) => f.viewed).map((f) => [f.path, f.viewed!])),
        diffSource: s.diffSource,
        pushes: 0,
    };
}
const rank = (c: GhCheck) => (c.status === "pending" ? 1 : c.status === "success" ? 2 : c.status === "skipped" || c.status === "neutral" ? 3 : 0);

function seed(): Map<number, Pr> {
    const prs: Pr[] = [];
    const stackOf = (n: number): GhStack => ({
        source: "github",
        base: "main",
        entries: [
            { number: 111, title: "Invoices: store amounts as integer cents", state: "open", head: "cents-1-schema", base: "main", position: 1 },
            { number: 112, title: "Invoices: read and write cents in the API", state: "open", head: "cents-2-api", base: "cents-1-schema", position: 2 },
            { number: 113, title: "Invoices: show cents in the web app", state: "draft", head: "cents-3-web", base: "cents-2-api", position: 3 },
        ].map((e) => ({ ...e, state: e.state as GhStack["entries"][number]["state"] })),
        ...(n ? {} : {}),
    });

    // The one with everything in it.
    const rich = makePr({
        n: 128,
        title: "Add SSO sign-in with SAML",
        head: "saml-sign-in",
        updated: ago(25 * MIN),
        review: "approved",
        labels: ["auth", "enhancement"],
        reviewers: [reviewer("kim", undefined, { codeOwner: true }), reviewer("sam-w", "approved"), reviewer("priya", "commented"), reviewer("acme/security")],
        files: FILES_128,
        author: "tomas",
        checks: [...CI_OK(), check("coverage", "failure", { runId: "9002", workflow: "Coverage" }), check("deploy preview", "success", { app: "Vercel", url: "https://vercel.example/acme/platform/128" }), check("docs", "skipped")],
        body: "Lets a company sign in through its identity provider.\n\n- `POST /auth/saml/callback` takes the provider's assertion, checks it (issuer, audience, expiry) and starts a session\n- sessions remember how they signed in (`via`)\n- the old shared-secret shim goes: nothing has used it since #96\n\nCloses #47. The relay state is only ever a path of ours, so it can't be used to send someone to another site.\n\n![The flow](https://example.com/saml-flow.png)\n\n<!-- reviewers: the fingerprint helpers are for #130 -->",
        viewer: { reviewedSha: sha("reviewed128") },
        more: { milestone: MILESTONES[0], assignees: [person("tomas")], reactions: reactions([["rocket", 2], ["thumbs_up", 3, true]]), closes: [{ number: 47, title: "Sign in with our identity provider", state: "open", url: `https://github.com/${REPO}/issues/47` }], commits: 6 },
    });
    const th = (path: string, line: number, more: Partial<GhThread>, comments: GhThread["comments"], hunk: string): GhThread => ({ id: id("T"), path, subject: "line", line, side: "new", originalLine: line, diffHunk: hunk, resolved: false, outdated: false, canResolve: true, canUnresolve: true, canReply: true, comments, ...more });
    const t1 = th(
        "src/auth/saml.ts",
        22,
        { resolved: true, resolvedBy: "tomas" },
        [comment("sam-w", "Should the skew be configurable? Our IdP's clock has drifted by a minute before.", ago(26 * HOUR)), comment("tomas", "Made it a constant for now; #130 moves it into `config.saml`.", ago(25 * HOUR))],
        "@@ -0,0 +16,7 @@\n+const CLOCK_SKEW_MS = 30_000;\n+\n+/** The identity provider's answer, checked: who signed in, or why it's refused. */\n+export function verifyAssertion(a: Assertion, now = Date.now()): { ok: true } | { ok: false; reason: string } {\n+    if (a.issuer !== config.saml.issuer) return { ok: false, reason: \"issuer\" };\n+    if (a.audience !== config.saml.audience) return { ok: false, reason: \"audience\" };\n+    if (a.notOnOrAfter + CLOCK_SKEW_MS < now) return { ok: false, reason: \"expired\" };",
    );
    const t2 = th(
        "src/auth/saml.ts",
        34,
        { startLine: 33 },
        [
            comment("priya", "A user who exists but is deactivated gets a session here.\n\n```suggestion\n    const user = await findUserByEmail(assertion.email);\n    if (!user || user.deactivated) return res.status(403).json({ error: \"no account\" });\n```", ago(5 * HOUR), { reactions: reactions([["eyes", 1]]) }),
            comment("tomas", "Good catch. I'll take the suggestion and add a test.", ago(4 * HOUR)),
        ],
        "@@ -0,0 +30,5 @@\n+        audit(\"saml.refused\", { reason: checked.reason });\n+        return res.status(401).json({ error: \"sign-in refused\" });\n+    }\n+    const user = await findUserByEmail(assertion.email);\n+    if (!user) return res.status(403).json({ error: \"no account\" });",
    );
    const t3 = th(
        "src/auth/sessions.ts",
        undefined as unknown as number,
        { outdated: true, originalLine: 16, line: undefined },
        [comment("kim", "`via` should be required here, or every old caller silently becomes a password session.", ago(30 * HOUR)), comment("tomas", "Defaulted it and listed the callers in the description.", ago(29 * HOUR))],
        "@@ -12,7 +14,7 @@ const TTL_MS = 12 * 60 * 60 * 1000;\n export const sessions = {\n-    async create(userId: string): Promise<Session> {\n+    async create(userId: string, via?: Session[\"via\"]): Promise<Session> {",
    );
    const t4 = th("src/auth/saml.ts", 42, {}, [{ ...comment(ME, "`//evil.example` is handled; what about `/\\\\evil.example`? Some browsers treat a backslash as a slash.", ago(40 * MIN)), pending: true }], "@@ -0,0 +40,3 @@\n+/** Where to go after signing in: only a path of ours, never another site's. */\n+export function relayTarget(state: unknown): string {\n+    if (typeof state !== \"string\" || !state.startsWith(\"/\") || state.startsWith(\"//\")) return \"/\";");
    const t5: GhThread = { ...th("README.md", undefined as unknown as number, { subject: "file", line: undefined, originalLine: undefined }, [comment("sam-w", "Worth a line on how to turn SAML on for a company (the two env vars).", ago(6 * HOUR))], ""), diffHunk: "" };
    rich.threads = [t1, t2, t3, t4, t5];
    rich.pendingReview = { id: "PRR_1", comments: 1, at: ago(40 * MIN), sha: rich.head.sha };
    rich.timeline = [
        { kind: "commits", commits: [{ sha: sha("a128"), subject: "Add SAML sign-in", author: "tomas", at: ago(2 * DAY) }, { sha: sha("b128"), subject: "Sessions remember how they signed in", author: "tomas", at: ago(2 * DAY - HOUR) }] },
        { kind: "event", event: "review_requested", actor: "tomas", at: ago(47 * HOUR), detail: "kim" },
        { kind: "event", event: "labeled", actor: "tomas", at: ago(47 * HOUR), detail: "auth" },
        { kind: "review", id: id("R"), author: "kim", state: "changes_requested", body: "The shape is right. One thing has to change before this goes in.", at: ago(30 * HOUR), url: `https://github.com/${REPO}/pull/128#pullrequestreview-1`, threads: [t3.id], canEdit: false },
        { kind: "force_push", actor: "tomas", at: ago(29 * HOUR), before: sha("b128"), after: sha("c128") },
        { kind: "review", id: id("R"), author: "sam-w", state: "commented", body: "", at: ago(26 * HOUR), threads: [t1.id], canEdit: false },
        { ...comment("renovate[bot]", "This branch is out of date with `main`. Rebase to pick up #126's lockfile change.", ago(20 * HOUR)), kind: "comment" },
        { kind: "commits", commits: [{ sha: sha("d128"), subject: "Refuse an expired assertion", author: "tomas", at: ago(8 * HOUR) }, { sha: sha("e128"), subject: "Remove the legacy SSO shim", author: "tomas", at: ago(7 * HOUR) }, { sha: sha("f128"), subject: "Test the relay target", author: "tomas", at: ago(7 * HOUR) }, { sha: rich.head.sha, subject: "Document SAML in the README", author: "tomas", at: ago(6 * HOUR) }] },
        { kind: "review", id: id("R"), author: "priya", state: "commented", body: "One real problem, and a nit on the README.", at: ago(5 * HOUR), threads: [t2.id, t5.id], canEdit: false },
        { ...comment(ME, "I'll look at the relay target today. @kim: are you happy with `via` now?", ago(4 * HOUR), { reactions: reactions([["thumbs_up", 1]]) }), kind: "comment" },
        { kind: "review", id: id("R"), author: "sam-w", state: "approved", body: "Looks good to me once Priya's point is in.", at: ago(3 * HOUR), threads: [], canEdit: false },
        { kind: "event", event: "review_requested", actor: "tomas", at: ago(2 * HOUR), detail: "acme/security" },
    ];
    prs.push(rich);

    prs.push(makePr({ n: 131, title: "Rate-limit the sign-in endpoints", author: ME, head: "sign-in-rate-limit", state: "draft", blockers: ["draft"], status: "blocked", updated: ago(50 * MIN), labels: ["auth"], checks: [check("build", "pending", { required: true }), check("lint", "success")] }));
    prs.push(makePr({ n: 127, title: "Move invoices to the new ledger tables", head: "ledger-tables", blockers: ["conflicts"], status: "dirty", updated: ago(3 * HOUR), labels: ["billing"], reviewers: [reviewer(ME)], more: { reviewers: [reviewer(ME)] } }));
    prs.push(makePr({ n: 126, title: "Update the lockfile for the March patches", author: "renovate[bot]", head: "renovate/march", blockers: ["behind"], status: "behind", updated: ago(5 * HOUR), labels: ["dependencies"], review: "approved", reviewers: [reviewer("kim", "approved")], diffSource: { source: "github", why: "untrusted" } }));
    prs.push(makePr({ n: 125, title: "Cache the plan lookup per request", author: ME, head: "plan-cache", blockers: ["changes_requested"], updated: ago(7 * HOUR), review: "changes_requested", reviewers: [reviewer("kim", "changes_requested")], labels: ["billing"], diffSource: { source: "github", why: "fetch_failed", note: "fatal: unable to access 'https://github.com/acme/platform/': Could not resolve host: github.com" } }));
    prs.push(makePr({ n: 124, title: "Show the team's seats on the billing page", author: "priya", head: "seats-on-billing", blockers: ["review_required"], updated: ago(9 * HOUR), review: "review_required", reviewers: [reviewer(ME), reviewer("kim")], merge: { reviewsNeeded: 1 }, labels: ["billing", "needs design"] }));
    prs.push(
        makePr({
            n: 123,
            title: "Retry webhook deliveries with backoff",
            author: "sam-w",
            head: "webhook-retries",
            blockers: ["checks_failing"],
            updated: ago(11 * HOUR),
            review: "approved",
            reviewers: [reviewer(ME, "approved")],
            labels: ["infra"],
            checks: [check("build", "success", { required: true }), check("test (unit)", "failure", { required: true }), check("test (e2e)", "timed-out", { required: true }), check("lint", "success"), check("typecheck", "success", { required: true }), check("license/cla", "success", { app: "CLA assistant" })],
        }),
    );
    prs.push(
        makePr({
            n: 122,
            title: "Paginate the audit log",
            author: "priya",
            head: "audit-log-pages",
            blockers: ["checks_pending"],
            updated: ago(14 * MIN),
            review: "approved",
            reviewers: [reviewer(ME, "approved")],
            checks: [check("build", "success", { required: true }), check("test (unit)", "pending", { required: true }), check("test (e2e)", "pending", { required: true }), check("security/scan", "pending", { required: true, expected: true, app: "Security", url: undefined }), check("lint", "success")],
        }),
    );
    prs.push(makePr({ n: 121, title: "Export invoices as CSV", author: "kim", head: "invoices-csv", blockers: ["checks_pending"], updated: ago(18 * MIN), review: "approved", reviewers: [reviewer(ME, "approved")], merge: { autoMerge: { method: "squash", by: "kim", at: ago(20 * MIN) } }, checks: [check("build", "success", { required: true }), check("test (e2e)", "pending", { required: true })], labels: ["billing"] }));
    prs.push(makePr({ n: 120, title: "Tidy the health check", author: "tomas", head: "health-check", blockers: ["checking"], status: "unknown", updated: ago(4 * MIN), checks: [] }));
    prs.push(makePr({ n: 119, title: "Hotfix: don't email deleted users", author: "kim", head: "hotfix-deleted-users", base: "release/1.7", blockers: ["blocked"], updated: ago(2 * HOUR), review: "approved", reviewers: [reviewer("sam-w", "approved")], viewer: { canMergeAsAdmin: true, permission: "admin" }, labels: ["bug"] }));
    prs.push(
        makePr({
            n: 118,
            title: "Fix a typo in the onboarding email",
            author: "wren-outside",
            head: "patch-1",
            blockers: ["no_permission"],
            updated: ago(2 * DAY),
            head_: { fork: true, repo: "wren-outside/platform", maintainerCanModify: false },
            viewer: { canUpdate: false, canComment: false, canUpdateBranch: false, canDeleteHeadRef: false, canEnableAutoMerge: false, permission: "read", cannotUpdate: ["Only its author or people with write access can change this."] },
            more: { locked: true },
            labels: ["good first issue"],
        }),
    );
    prs.push(makePr({ n: 117, title: "Speed up the invoice list query", author: ME, head: "invoice-list-index", updated: ago(35 * MIN), review: "approved", reviewers: [reviewer("kim", "approved")], merge: { queue: { position: 3, state: "QUEUED" } }, labels: ["billing"] }));
    prs.push(makePr({ n: 111, title: "Invoices: store amounts as integer cents", author: ME, head: "cents-1-schema", updated: ago(26 * HOUR), review: "approved", reviewers: [reviewer("kim", "approved")], more: { stack: stackOf(111) }, labels: ["billing"] }));
    prs.push(makePr({ n: 112, title: "Invoices: read and write cents in the API", author: ME, head: "cents-2-api", base: "cents-1-schema", updated: ago(25 * HOUR), blockers: ["review_required"], review: "review_required", reviewers: [reviewer("kim")], more: { stack: stackOf(112) }, labels: ["billing"] }));
    prs.push(makePr({ n: 113, title: "Invoices: show cents in the web app", author: ME, head: "cents-3-web", base: "cents-2-api", state: "draft", blockers: ["draft"], updated: ago(24 * HOUR), more: { stack: stackOf(113) }, labels: ["billing"] }));
    prs.push(
        makePr({
            n: 115,
            title: "Feature flags: read them from the database",
            author: ME,
            head: "flags-2-read",
            base: "flags-1-table",
            updated: ago(3 * DAY),
            blockers: ["behind"],
            status: "behind",
            more: { stack: { source: "branches", base: "main", entries: [{ number: 114, title: "Feature flags: the table", state: "merged", head: "flags-1-table", base: "main", position: 1 }, { number: 115, title: "Feature flags: read them from the database", state: "open", head: "flags-2-read", base: "flags-1-table", position: 2 }] } },
        }),
    );
    prs.push(makePr({ n: 114, title: "Feature flags: the table", author: ME, head: "flags-1-table", state: "merged", updated: ago(4 * DAY) }));
    prs.push(makePr({ n: 110, title: "Drop Node 18 from CI", author: "kim", head: "drop-node-18", state: "merged", updated: ago(6 * DAY), labels: ["infra"], head_: { deleted: true } }));
    prs.push(makePr({ n: 109, title: "Try bun's built-in SQLite for tests", author: "tomas", head: "bun-sqlite", state: "closed", updated: ago(9 * DAY) }));
    prs.push(makePr({ n: 140, title: "Money as integer cents, everywhere", author: "priya", head: "cents-everywhere", updated: ago(90 * MIN), blockers: ["review_required"], review: "review_required", reviewers: [reviewer(ME)], files: manyFiles(), labels: ["billing"], more: { commits: 41 } }));
    for (const p of prs) for (const e of p.stack?.entries ?? []) e.title = prs.find((x) => x.number === e.number)?.title ?? e.title;
    return new Map(prs.map((p) => [p.number, p]));
}

function summary(p: Pr): GhPrSummary {
    return {
        number: p.number,
        title: p.title,
        url: p.url,
        state: p.state,
        author: p.author,
        head: p.head.ref,
        base: p.base.ref,
        fork: p.head.fork,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        additions: p.additions,
        deletions: p.deletions,
        changedFiles: p.changedFiles,
        comments: p.timeline.filter((i) => i.kind === "comment").length + p.threads.reduce((n, t) => n + t.comments.length, 0),
        labels: p.labels,
        review: p.review,
        checks: p.checks.rollup,
        reviewRequested: p.reviewers.some((r) => r.requested && r.actor.login === ME),
        autoMerge: Boolean(p.merge.autoMerge),
        inMergeQueue: p.merge.queue?.position !== undefined,
        ...(p.stack ? { stack: { position: p.stack.entries.find((e) => e.number === p.number)?.position ?? 1, size: p.stack.entries.length } } : {}),
    };
}

// ---------------------------------------------------------------------------
// Issues

type Issue = GhIssueDetail;
function seedIssues(): Map<number, Issue> {
    const mk = (n: number, title: string, o: Partial<Issue> & { labels?: GhLabel[] } = {}): Issue => ({
        id: `I_${n}`,
        repo: REPO,
        number: n,
        url: `https://github.com/${REPO}/issues/${n}`,
        title,
        body: `${title}.\n\n**Steps**\n\n1. Open the billing page\n2. Look at the total\n\nExpected the amount in the invoice's currency.`,
        state: "open",
        author: "kim",
        createdAt: ago((60 - n) * DAY),
        updatedAt: ago((53 - n) * HOUR * 5),
        labels: [],
        assignees: [],
        reactions: [],
        linkedPrs: [],
        timeline: [],
        viewer: { canUpdate: true, canClose: true, canReopen: true, canLabel: true, canAssign: true, canComment: true, canSetMilestone: true },
        fetchedAt: Date.now(),
        ...o,
    });
    const list = [
        mk(52, "Invoice totals are off by a cent for some currencies", { labels: [label("bug"), label("billing")], assignees: [person(ME)], linkedPrs: [{ number: 140, title: "Money as integer cents, everywhere", state: "open", url: "", closes: true }, { number: 111, title: "Invoices: store amounts as integer cents", state: "open", url: "", closes: false }], milestone: MILESTONES[0], reactions: reactions([["thumbs_up", 4], ["eyes", 1, true]]) }),
        mk(51, "Audit log page times out past 10,000 entries", { labels: [label("bug"), label("infra")], author: "sam-w", linkedPrs: [{ number: 122, title: "Paginate the audit log", state: "open", url: "", closes: true }] }),
        mk(50, "Let admins export invoices", { labels: [label("enhancement"), label("billing")], author: "priya", assignees: [person("kim")] }),
        mk(49, "Dark mode for the billing page", { labels: [label("enhancement"), label("needs design")], author: "tomas" }),
        mk(48, "Webhook deliveries are never retried", { labels: [label("bug")], author: "sam-w", assignees: [person("sam-w"), person(ME)] }),
        mk(47, "Sign in with our identity provider", { labels: [label("auth"), label("enhancement")], author: "kim", assignees: [person("tomas")], linkedPrs: [{ number: 128, title: "Add SSO sign-in with SAML", state: "open", url: "", closes: true }], locked: false }),
        mk(46, "Typo in the onboarding email", { state: "closed", reason: "completed", closedAt: ago(2 * DAY), labels: [label("good first issue")], author: "wren-outside" }),
        mk(45, "Support Internet Explorer 11", { state: "closed", reason: "not_planned", closedAt: ago(30 * DAY), author: "tomas" }),
        mk(44, "Totals wrong for JPY invoices", { state: "closed", reason: "duplicate", closedAt: ago(10 * DAY), author: "priya", duplicateOf: { number: 52, title: "Invoice totals are off by a cent for some currencies", state: "open", url: "" } }),
    ];
    const first = list[0]!;
    first.timeline = [
        { kind: "event", event: "labeled", actor: "kim", at: ago(7 * DAY), detail: "bug" },
        { kind: "event", event: "assigned", actor: "kim", at: ago(7 * DAY), detail: ME },
        { ...comment("priya", "It's the float math in `invoiceTotal`: 0.1 + 0.2 strikes again. JPY has no minor unit, which is why #44 looked different.", ago(6 * DAY), { reactions: reactions([["thumbs_up", 2]]) }), kind: "comment" },
        { kind: "event", event: "referenced", actor: "priya", at: ago(5 * DAY), detail: "#140" },
        { ...comment(ME, "Agreed. I've started on storing cents (#111); the API and the web app follow.", ago(4 * DAY)), kind: "comment" },
        { kind: "event", event: "milestoned", actor: "kim", at: ago(3 * DAY), detail: "1.8" },
    ];
    return new Map(list.map((i) => [i.number, i]));
}
const issueSummary = (i: Issue): GhIssueSummary => ({ number: i.number, title: i.title, url: i.url, state: i.state, reason: i.reason, author: i.author, labels: i.labels, assignees: i.assignees.map((a) => a.login), comments: i.timeline.filter((x) => x.kind === "comment").length, createdAt: i.createdAt, updatedAt: i.updatedAt, linkedPrs: i.linkedPrs.filter((l) => l.closes).length });

const FORMS: GhIssueForms = {
    blank: true,
    links: [{ name: "Ask on the forum", url: "https://forum.acme.example", about: "Questions and how-tos" }],
    templates: [
        {
            kind: "form",
            file: "bug.yml",
            name: "Bug report",
            about: "Something isn't working as it should",
            title: "[Bug]: ",
            labels: ["bug"],
            fields: [
                { type: "markdown", value: "Thanks for taking the time. Search the open issues first: it may be known." },
                { type: "input", id: "summary", label: "What happened?", placeholder: "In a sentence", required: true },
                { type: "textarea", id: "steps", label: "Steps to reproduce", description: "What you did, in order.", required: true },
                { type: "textarea", id: "logs", label: "Logs", description: "Anything the console or the server printed.", render: "shell" },
                { type: "dropdown", id: "where", label: "Where", options: ["Web app", "API", "Billing", "Sign-in"], required: true },
                { type: "dropdown", id: "browsers", label: "Browsers", options: ["Chrome", "Firefox", "Safari", "Edge"], multiple: true },
                { type: "checkboxes", id: "terms", label: "Before you send", options: ["I searched the open issues", "This isn't a security problem"], required: true },
            ],
        },
        { kind: "markdown", file: "feature.md", name: "Feature request", about: "Suggest something new", title: "", labels: ["enhancement"], body: "## What would you like?\n\n\n## Why\n\n\n## Anything else\n" },
    ],
};

// ---------------------------------------------------------------------------
// The backend

export function demoGithub(asked: string): { call(method: string, params: unknown): Promise<unknown>; onEvent(fn: (e: ServerEvent) => void): () => void } {
    const mode = asked.includes(":") ? asked.slice(asked.indexOf(":") + 1) : "";
    const prs = seed();
    const issues = seedIssues();
    let views: GhSavedView[] = [...BUILTIN_VIEWS, { id: "view:bugs", kind: "issue", name: "Bugs", query: "is:open label:bug" }, { id: "view:billing", kind: "pr", name: "Billing", query: "is:open label:billing", repo: REPO }];
    const listeners = new Set<(e: ServerEvent) => void>();
    const emit = (e: ServerEvent) => {
        for (const fn of listeners) fn(e);
    };
    let cwd = "";
    let signedIn = mode !== "signed-out";
    /** In `no-model`: a model was set up since (a comment saying "model"). */
    let modelSet = false;
    let reads = 0;
    const guides = new Map<number, GhGuideState>();
    const writing = new Map<number, { stop: () => void }>();
    const watched = new Set<number>();
    const livened = new Set<number>();

    const pr = (n: number): Pr => prs.get(n) ?? refuse(`#${n} isn't in ${REPO}, or you can't see it.`, "not_found");
    const issue = (n: number): Issue => issues.get(n) ?? refuse(`#${n} isn't in ${REPO}, or you can't see it.`, "not_found");
    const out = (p: Pr): GhPrDetail => {
        const { files: _f, viewed: _v, diffSource: _d, pushes: _p, ...detail } = p;
        return structuredClone({ ...detail, fetchedAt: Date.now(), rate: { remaining: mode === "rate" ? 62 : 4870 - reads, resetAt: Date.now() + 23 * MIN } });
    };
    const touched = (p: Pr | Issue) => (p.updatedAt = Date.now());
    const changed = (p: Pr) => emit({ type: "github.pr", cwd, repo: REPO, number: p.number, detail: out(p) });

    const context = (): GhContext => {
        if (mode === "no-gh") refuse("The GitHub CLI isn't installed.", "gh_missing");
        if (!signedIn) refuse("Sign in to GitHub.", "sign_in");
        if (mode === "sso") refuse("Authorize this sign-in for acme.", "sso", { url: "https://github.com/orgs/acme/sso" });
        if (mode === "not-git") refuse("This folder isn't a Git repository.", "not_git");
        if (mode === "not-github") refuse("This project isn't on GitHub.", "not_github");
        if (mode === "unreachable") refuse("Couldn't reach GitHub.", "network");
        if (mode === "limit") refuse("GitHub's limit is used up for now.", "rate_limited", { retryAt: Date.now() + 23 * MIN });
        if (mode === "gone") refuse(`${REPO} isn't on GitHub, or this account can't see it.`, "not_found");
        return {
            repos: [
                { repo: REPO, remote: "upstream", private: true, hasIssues: mode !== "issues-off", archived: mode === "archived", defaultBranch: "main", permission: mode === "read-only" ? "read" : "write" },
                { repo: "dana/platform", remote: "origin", fork: true, parent: REPO, private: true, hasIssues: false, defaultBranch: "main", permission: "admin" },
            ],
            repo: REPO,
            viewer: ME,
            permission: mode === "read-only" ? "read" : "write",
            rate: { remaining: mode === "rate" ? 62 : 4870, resetAt: Date.now() + 23 * MIN },
        };
    };

    /** A search, as far as the demo reads GitHub's syntax. */
    function matches<T extends { title: string; author: string; labels: GhLabel[]; number: number }>(q: string, x: T, is: (word: string) => boolean | undefined, extra: (key: string, value: string) => boolean | undefined): boolean {
        if ((q.match(/"/g)?.length ?? 0) % 2) refuse('GitHub couldn\'t read the search: a quote (") is never closed.', "invalid");
        if (/\bunreachable\b/.test(q)) refuse("Couldn't reach GitHub.", "network");
        for (const raw of q.split(/\s+/).filter(Boolean)) {
            const neg = raw.startsWith("-");
            const word = neg ? raw.slice(1) : raw;
            const [key, ...rest] = word.split(":");
            const value = rest.join(":").replace(/^@me$/, ME);
            let ok: boolean | undefined;
            if (!rest.length) ok = x.title.toLowerCase().includes(word.toLowerCase().replace(/"/g, "")) || String(x.number) === word.replace(/^#/, "");
            else if (key === "is") ok = is(value);
            else if (key === "author") ok = x.author === value;
            else if (key === "label") ok = x.labels.some((l) => l.name === value.replace(/"/g, ""));
            else ok = extra(key!, value);
            if (ok === undefined) ok = true;
            if (ok === neg) return false;
        }
        return true;
    }
    const page = <T>(all: T[], p: { after?: string; limit?: number; query: string }, total = all.length) => {
        const from = p.after ? Number(p.after) : 0;
        const limit = p.limit ?? 50;
        const items = limit === 0 ? [] : all.slice(from, from + limit);
        const next = from + limit;
        return { repo: REPO, query: `repo:${REPO} ${p.query}`.trim(), total, items, ...(limit !== 0 && next < all.length ? { after: String(next) } : {}), fetchedAt: Date.now(), rate: { remaining: mode === "rate" ? 62 : 4870 - reads, resetAt: Date.now() + 23 * MIN } };
    };

    function diffOf(p: Pr, o: { head: string; range?: GhPrDiff["range"]; path?: string; full?: boolean; lines?: number }): GhPrDiff {
        const range = o.range ?? { kind: "all" as const };
        let files = p.files;
        if (range.kind === "since") files = files.slice(0, Math.max(1, Math.ceil(files.length / 4)));
        if (range.kind === "commit") files = files.filter((_, i) => (parseInt(range.sha.slice(0, 4), 16) + i) % 3 === 0).slice(0, 12);
        if (o.path) files = files.filter((f) => f.path === o.path);
        let budget = o.lines ?? Infinity;
        let added = 0;
        let removed = 0;
        const github = p.diffSource?.source === "github";
        const made: GhPrFile[] = files.map((f) => {
            const big = f.path === "test/fixtures/invoices.json";
            // What was pushed: two lines at the top of the first file it adds, and the account check in it rewritten.
            // So a comment being written there moves down with its line, or finds its line gone.
            const pushed = p.pushes > 0 && o.head === p.head.sha && f === p.files[0] && f.status === "added";
            const edits = pushed ? f.edits.map((e) => ({ ...e, add: ["// Refuses a deactivated account.", "", ...e.add.map((l) => l.replace("if (!user)", "if (!user || user.deactivated)"))] })) : f.edits;
            const d = hunksOf(f.old, edits, o.full ? undefined : 3);
            const counts = big ? { added: 24_860, removed: 310 } : { added: d.added, removed: d.removed };
            added += counts.added;
            removed += counts.removed;
            const rows = d.hunks.reduce((n, h) => n + h.lines.length, 0);
            const deferred = !o.path && budget < rows;
            budget -= rows;
            return {
                path: f.path,
                status: f.status,
                change: f.from ? "renamed" : f.status,
                ...(f.from ? { from: f.from } : {}),
                ...counts,
                hunks: deferred ? [] : d.hunks,
                ...(deferred ? { deferred: true } : {}),
                ...(f.note ? { note: github && f.path.endsWith(".png") ? "Too large to show here" : f.note } : {}),
                lines: d.lines,
                viewed: p.viewed[f.path] ?? "unviewed",
            };
        });
        return { repo: REPO, number: p.number, head: o.head, base: p.base.sha, range, source: "local", ...p.diffSource, ...(range.kind === "since" && p.pushes > 1 ? { rewritten: true } : {}), files: made, added, removed };
    }

    function logOf(c: GhCheck): GhCheckLog {
        if (c.name === "test (e2e)" && c.status === "timed-out") refuse("The log has expired.", "not_found");
        const failed = c.status === "failure";
        const lines: string[] = [`Run bun test ${c.name.includes("unit") ? "test/unit" : "--coverage"}`, "bun test v1.4.4", ""];
        for (let i = 0; i < 46; i++) lines.push(`✓ ${["sessions", "invoices", "webhooks", "audit", "users", "plans"][i % 6]} › ${["creates", "reads", "refuses", "expires", "lists", "retries"][i % 5]} ${i + 1} [${(1.2 + (i % 9) * 0.37).toFixed(2)}ms]`);
        if (failed && c.name === "coverage") lines.push("", "File                    | % Lines | Uncovered", "src/auth/saml.ts        |   71.40 | 44-52", "", "error: coverage 78.2% is below the threshold of 80%", "##[error]Process completed with exit code 1.");
        else if (failed)
            lines.push(
                "",
                "✗ webhooks › retries a failed delivery with backoff [5002.41ms]",
                "",
                "error: expect(received).toBe(expected)",
                "",
                "Expected: 3",
                "Received: 1",
                "",
                "      at <anonymous> (test/unit/webhooks.test.ts:48:31)",
                "",
                " 46 pass",
                " 1 fail",
                " 131 expect() calls",
                "Ran 47 tests across 6 files. [6.21s]",
                "##[error]Process completed with exit code 1.",
            );
        else lines.push("", " 46 pass", " 0 fail", "Ran 46 tests across 6 files. [1.84s]");
        return { check: c.id, text: lines.join("\n"), url: c.url };
    }

    const STOPS: Omit<GhGuideStop, "id">[] = [
        { title: "Start with what's checked", why: "`verifyAssertion` is the whole trust decision: the issuer, the audience and the expiry. Everything after it assumes a `true` here.", spots: [{ path: "src/auth/saml.ts", start: 20, end: 26 }] },
        { title: "Then how a session starts", why: "The callback turns a checked assertion into a session. Note who gets one: a user found by email, with no check that the account is still active.", spots: [{ path: "src/auth/saml.ts", start: 28, end: 41 }, { path: "src/auth/sessions.ts", start: 16, end: 18 }] },
        { title: "The redirect after signing in", why: "`relayTarget` is what keeps this from being an open redirect. Read it with the tests beside it.", spots: [{ path: "src/auth/saml.ts", start: 43, end: 47 }, { path: "test/saml.test.ts", start: 18, end: 22 }] },
        { title: "Where it's wired in", why: "One route, and the two settings it reads. The defaults point at production's identity provider.", spots: [{ path: "src/auth/routes.ts", start: 10 }, { path: "src/config.ts", start: 8, end: 11 }] },
        { title: "What's removed", why: "The shared-secret shim goes. Nothing calls it, but it's the one deletion that could break an old integration.", spots: [{ path: "src/auth/legacy-sso.ts", side: "old", start: 1, end: 6 }] },
    ];
    const guideFor = (p: Pr, stops: GhGuideStop[]): GhGuide => ({ repo: REPO, number: p.number, head: p.head.sha, base: p.base.sha, model: "mock:mock-opus", createdAt: Date.now(), overview: "Adds sign-in through a company's identity provider (SAML): one new route, a checked assertion, and a session that remembers how it started. The risk is in what's trusted from the provider's answer, so the tour starts there.", stops, rest: p.files.map((f) => f.path).filter((path) => !stops.some((s) => s.spots.some((x) => x.path === path))), cost: 0.07, ...(p.files.length > 100 ? { unread: 140, partly: [...new Set([...stops.flatMap((s) => s.spots.filter((x) => x.partly).map((x) => x.path)), p.files[0]!.path])] } : {}) });
    const guideEvent = (p: Pr, state: GhGuideState) => (guides.set(p.number, state), emit({ type: "github.guide", cwd, repo: REPO, number: p.number, head: p.head.sha, state }));

    /** True when it merged and left the branch it was to delete. */
    function prAct(p: Pr, a: GhPrAction): boolean | void {
        const text = "body" in a && typeof a.body === "string" ? a.body : "title" in a && typeof a.title === "string" ? a.title : "";
        if (/\bfail\b/i.test(text)) refuse("GitHub refused it: the demo refuses anything with “fail” in it.");
        const say = (item: GhTimelineItem) => p.timeline.push(item);
        const event = (ev: Extract<GhTimelineItem, { kind: "event" }>["event"], detail?: string) => say({ kind: "event", event: ev, actor: ME, at: Date.now(), ...(detail ? { detail } : {}) });
        const find = (cid: string) => {
            for (const t of p.threads) {
                const c = t.comments.find((x) => x.id === cid);
                if (c) return { c, t };
            }
            const c = p.timeline.find((x) => x.kind === "comment" && x.id === cid) as GhComment | undefined;
            return c ? { c } : undefined;
        };
        switch (a.kind) {
            case "comment":
                if (/^push$/i.test(a.body.trim())) return void push(p);
                if (/^model$/i.test(a.body.trim())) return void (modelSet = true);
                // Keeping it up to date starts failing, a moment after this answer: for a reason of its own, or the limit.
                if (/^(behind|limit)$/i.test(a.body.trim())) {
                    const limit = /limit/i.test(a.body);
                    const error = limit ? { code: "rate_limited" as const, message: "GitHub's limit is used up for now.", retryAt: Date.now() + 23 * MIN } : { code: "no_access" as const, message: "This account can't see this pull request any more." };
                    return void setTimeout(() => emit({ type: "github.prError", cwd, repo: REPO, number: p.number, error }), 400);
                }
                say({ ...comment(ME, a.body, Date.now()), kind: "comment" });
                break;
            case "editComment": {
                const f = find(a.id);
                if (f) Object.assign(f.c, { body: a.body, edited: true });
                break;
            }
            case "deleteComment": {
                const f = find(a.id);
                if (f?.t) {
                    f.t.comments = f.t.comments.filter((c) => c.id !== a.id);
                    if (!f.t.comments.length) p.threads = p.threads.filter((t) => t !== f.t);
                    if (f.c && (f.c as GhThread["comments"][number]).pending && p.pendingReview) p.pendingReview.comments = Math.max(0, p.pendingReview.comments - 1);
                } else p.timeline = p.timeline.filter((x) => !(x.kind === "comment" && x.id === a.id));
                break;
            }
            case "reply": {
                if (!a.review && p.pendingReview) refuse("You have a review in progress: add the reply to it.", "conflict");
                const t = p.threads.find((x) => x.id === a.thread) ?? refuse("That thread is gone.", "not_found");
                t.comments.push({ ...comment(ME, a.body, Date.now()), ...(a.review ? { pending: true } : {}) });
                if (a.review && p.pendingReview) p.pendingReview.comments++;
                break;
            }
            case "resolve": {
                const t = p.threads.find((x) => x.id === a.thread);
                if (t) Object.assign(t, { resolved: a.resolved, resolvedBy: a.resolved ? ME : undefined });
                break;
            }
            case "lineComment":
            case "draft": {
                const now = a.kind === "lineComment";
                if (now && p.pendingReview) refuse("You have a review in progress: add this to it, or submit it first.", "conflict");
                if (a.head !== p.head.sha) refuse("New commits arrived. Comment on the latest version.", "stale");
                const file = p.files.find((f) => f.path === a.path) ?? refuse(`${a.path} isn't in this pull request.`, "invalid");
                const lines = hunksOf(file.old, file.edits, 3).hunks.flatMap((h) => h.lines);
                const at = lines.findIndex((l) => (a.side === "old" ? l.t !== "add" && l.a === a.line : l.t !== "del" && l.b === a.line));
                const tail = a.subject === "file" ? "" : `@@ -1,1 +1,1 @@\n${lines.slice(Math.max(0, at - 3), at + 1).map((l) => (l.t === "add" ? "+" : l.t === "del" ? "-" : " ") + l.text).join("\n")}`;
                const t: GhThread = { id: id("T"), path: a.path, subject: a.subject, line: a.line, startLine: a.startLine, side: a.side ?? "new", startSide: a.startSide, originalLine: a.line, diffHunk: tail, resolved: false, outdated: false, canResolve: true, canUnresolve: true, canReply: true, comments: [{ ...comment(ME, a.body, Date.now()), ...(now ? {} : { pending: true }) }] };
                p.threads.push(t);
                if (now) say({ kind: "review", id: id("R"), author: ME, state: "commented", body: "", at: Date.now(), threads: [t.id], canEdit: true });
                else p.pendingReview = { id: p.pendingReview?.id ?? id("PRR"), comments: (p.pendingReview?.comments ?? 0) + 1, at: p.pendingReview?.at ?? Date.now(), sha: p.pendingReview?.sha ?? a.head };
                break;
            }
            case "submitReview": {
                if (p.viewer.isAuthor && a.event !== "comment") refuse("You can't approve or request changes on your own pull request.", "not_allowed");
                const mine = p.threads.filter((t) => t.comments.some((c) => c.pending));
                for (const t of mine) for (const c of t.comments) delete c.pending;
                const state = a.event === "approve" ? "approved" : a.event === "request_changes" ? "changes_requested" : "commented";
                say({ kind: "review", id: id("R"), author: ME, state, body: a.body ?? "", at: Date.now(), threads: mine.filter((t) => !p.timeline.some((i) => i.kind === "review" && i.threads.includes(t.id))).map((t) => t.id), canEdit: true });
                p.pendingReview = undefined;
                p.viewer.reviewedSha = p.head.sha;
                const r = p.reviewers.find((x) => x.actor.login === ME);
                if (r) Object.assign(r, { requested: false, state, at: Date.now() });
                else p.reviewers.push({ actor: person(ME), requested: false, state, at: Date.now() });
                if (a.event === "approve") {
                    p.review = "approved";
                    p.merge.blockers = p.merge.blockers.filter((b) => b !== "review_required" && b !== "changes_requested");
                } else if (a.event === "request_changes") {
                    p.review = "changes_requested";
                    if (!p.merge.blockers.includes("changes_requested")) p.merge.blockers = ["changes_requested", ...p.merge.blockers.filter((b) => b !== "review_required")];
                }
                break;
            }
            case "discardReview":
                for (const t of p.threads) t.comments = t.comments.filter((c) => !c.pending);
                p.threads = p.threads.filter((t) => t.comments.length);
                p.pendingReview = undefined;
                break;
            case "reviewers":
                for (const login of a.remove ?? []) p.reviewers = p.reviewers.filter((r) => !(r.actor.login === login && r.requested));
                for (const login of a.add ?? []) if (!p.reviewers.some((r) => r.actor.login === login)) (p.reviewers.push({ actor: person(login), requested: true }), event("review_requested", login));
                for (const login of a.rerequest ?? []) {
                    const r = p.reviewers.find((x) => x.actor.login === login);
                    if (r) Object.assign(r, { requested: true });
                    event("review_requested", login);
                }
                break;
            case "edit":
                if (a.title !== undefined) (event("renamed", a.title), (p.title = a.title));
                if (a.body !== undefined) p.body = a.body;
                if (a.base !== undefined) {
                    p.base.ref = a.base;
                    event("base_changed", a.base);
                    if (p.stack) p.stack = undefined;
                    p.merge.blockers = p.merge.blockers.filter((b) => b !== "behind");
                }
                break;
            case "draftState":
                p.state = a.draft ? "draft" : "open";
                p.merge.blockers = a.draft ? ["draft", ...p.merge.blockers.filter((b) => b !== "draft")] : p.merge.blockers.filter((b) => b !== "draft");
                event(a.draft ? "draft" : "ready");
                break;
            case "merge":
                if (a.head !== p.head.sha) refuse("New commits arrived. Review them before merging.", "stale");
                p.state = "merged";
                p.mergedAt = Date.now();
                p.mergedBy = ME;
                p.merge.blockers = [];
                p.merge.autoMerge = undefined;
                event("merged", p.base.ref);
                // GitHub merged it and wouldn't delete the branch: said in the answer.
                if (a.deleteBranch && /\bkeep\b/i.test(`${a.subject ?? ""} ${a.body ?? ""}`)) return true;
                if (a.deleteBranch) (p.head.deleted = true), event("head_deleted", p.head.ref);
                break;
            case "autoMerge":
                p.merge.autoMerge = a.on ? { method: a.method ?? "squash", by: ME, at: Date.now() } : undefined;
                event(a.on ? "auto_merge_enabled" : "auto_merge_disabled");
                break;
            case "queue":
                p.merge.queue = a.on ? { position: 4, state: "QUEUED" } : {};
                break;
            case "updateBranch":
                if (p.number === 115) refuse(`Can't update: conflicts with ${p.base.ref}.`, "conflict");
                p.merge.blockers = p.merge.blockers.filter((b) => b !== "behind");
                p.merge.status = p.merge.blockers.length ? "blocked" : "clean";
                push(p, 1);
                break;
            case "state":
                p.state = a.open ? "open" : "closed";
                event(a.open ? "reopened" : "closed");
                break;
            case "labels":
                p.labels = [...p.labels.filter((l) => !a.remove?.includes(l.name)), ...(a.add ?? []).filter((n) => !p.labels.some((l) => l.name === n)).map((n) => LABELS.find((l) => l.name === n) ?? { name: n, color: "ededed" })];
                break;
            case "assignees":
                p.assignees = [...p.assignees.filter((x) => !a.remove?.includes(x.login)), ...(a.add ?? []).filter((n) => !p.assignees.some((x) => x.login === n)).map(person)];
                break;
            case "milestone":
                p.milestone = a.number === null ? undefined : MILESTONES.find((m) => m.number === a.number);
                break;
            case "rerunCheck":
            case "rerunFailed":
                for (const c of p.checks.items) if (a.kind === "rerunCheck" ? c.id === a.check : c.runId === a.run && c.canRerun) Object.assign(c, { status: "pending", completedAt: undefined, startedAt: Date.now(), canRerun: false });
                p.checks.rollup = "pending";
                p.checks.items.sort((x, y) => rank(x) - rank(y));
                if (p.merge.blockers.includes("checks_failing") && !p.checks.items.some((c) => c.required && c.status === "failure")) p.merge.blockers = p.merge.blockers.map((b) => (b === "checks_failing" ? "checks_pending" : b));
                break;
            case "react": {
                const target = a.subject === p.id ? p : find(a.subject)?.c;
                if (target) react(target, a.content, a.on);
                break;
            }
        }
        touched(p);
    }
    const react = (target: { reactions: GhReaction[] }, content: GhReactionContent, on: boolean) => {
        const r = target.reactions.find((x) => x.content === content);
        if (r) Object.assign(r, { count: Math.max(0, r.count + (on ? 1 : -1) * (r.viewer === on ? 0 : 1)), viewer: on });
        else if (on) target.reactions.push({ content, count: 1, viewer: true });
        target.reactions = target.reactions.filter((x) => x.count > 0);
    };
    /** Commits arrive: a new head, and the threads on what they changed go out of date. */
    function push(p: Pr, n = 2) {
        p.pushes++;
        const head = sha(`push${p.number}${p.pushes}`);
        p.timeline.push({ kind: "commits", commits: Array.from({ length: n }, (_, i) => ({ sha: i === n - 1 ? head : sha(`push${p.number}${p.pushes}${i}`), subject: i ? "Add a test for it" : "Refuse a deactivated user", author: p.author, at: Date.now() })) });
        p.head.sha = head;
        p.commits += n;
        const t = p.threads.find((x) => !x.outdated && !x.resolved && x.subject === "line" && !x.comments.some((c) => c.pending));
        if (t) Object.assign(t, { outdated: true, line: undefined });
        // The first push puts two lines at the top of the first file (diffOf): GitHub moves the threads under them down.
        if (p.pushes === 1 && p.files[0]?.status === "added") for (const x of p.threads) if (x.path === p.files[0].path && x.line !== undefined) Object.assign(x, { line: x.line + 2, ...(x.startLine !== undefined ? { startLine: x.startLine + 2 } : {}) });
        const g = guides.get(p.number);
        if (g?.guide) guides.set(p.number, { ...g, status: "ready", stale: { files: [p.files[0]!.path] }, guide: { ...g.guide, stops: g.guide.stops.map((s, i) => (i < 2 ? { ...s, changedSince: true } : s)) } });
        touched(p);
    }

    function issueAct(i: Issue, a: GhIssueAction): void {
        const text = "body" in a && typeof a.body === "string" ? a.body : "title" in a && typeof a.title === "string" ? a.title : "";
        if (/\bfail\b/i.test(text)) refuse("GitHub refused it: the demo refuses anything with “fail” in it.");
        const event = (ev: Extract<GhTimelineItem, { kind: "event" }>["event"], detail?: string) => i.timeline.push({ kind: "event", event: ev, actor: ME, at: Date.now(), ...(detail ? { detail } : {}) });
        const find = (cid: string) => i.timeline.find((x) => x.kind === "comment" && x.id === cid) as GhComment | undefined;
        switch (a.kind) {
            case "comment":
                i.timeline.push({ ...comment(ME, a.body, Date.now()), kind: "comment" });
                break;
            case "editComment":
                Object.assign(find(a.id) ?? {}, { body: a.body, edited: true });
                break;
            case "deleteComment":
                i.timeline = i.timeline.filter((x) => !(x.kind === "comment" && x.id === a.id));
                break;
            case "edit":
                if (a.title !== undefined) (event("renamed", a.title), (i.title = a.title));
                if (a.body !== undefined) i.body = a.body;
                break;
            case "state":
                if (a.reason === "duplicate" && a.duplicateOf !== undefined) {
                    const of = issue(a.duplicateOf);
                    i.duplicateOf = { number: of.number, title: of.title, state: of.state, url: of.url };
                } else i.duplicateOf = undefined;
                i.state = a.open ? "open" : "closed";
                i.reason = a.open ? undefined : (a.reason ?? "completed");
                i.closedAt = a.open ? undefined : Date.now();
                event(a.open ? "reopened" : "closed");
                break;
            case "labels":
                i.labels = [...i.labels.filter((l) => !a.remove?.includes(l.name)), ...(a.add ?? []).filter((n) => !i.labels.some((l) => l.name === n)).map((n) => LABELS.find((l) => l.name === n) ?? { name: n, color: "ededed" })];
                break;
            case "assignees":
                i.assignees = [...i.assignees.filter((x) => !a.remove?.includes(x.login)), ...(a.add ?? []).filter((n) => !i.assignees.some((x) => x.login === n)).map(person)];
                break;
            case "milestone":
                i.milestone = a.number === null ? undefined : MILESTONES.find((m) => m.number === a.number);
                break;
            case "react": {
                const target = a.subject === i.id ? i : find(a.subject);
                if (target) react(target, a.content, a.on);
                break;
            }
        }
        touched(i);
    }

    /** A watched pull request gets company, once: a reply arrives, pending checks finish. */
    function liven(p: Pr) {
        if (livened.has(p.number)) return;
        livened.add(p.number);
        if (p.number === 128)
            setTimeout(() => {
                if (!watched.has(128)) return void livened.delete(128);
                const t = p.threads.find((x) => x.comments.some((c) => c.author === "priya") && !x.resolved);
                t?.comments.push(comment("priya", "Thanks. A test for the deactivated case and I'm happy.", Date.now()));
                touched(p);
                changed(p);
            }, 25_000);
        if (p.number === 122)
            setTimeout(() => {
                if (!watched.has(122)) return void livened.delete(122);
                for (const c of p.checks.items) if (c.status === "pending") Object.assign(c, { status: "success", completedAt: Date.now(), expected: undefined });
                p.checks.rollup = "passing";
                p.merge.blockers = [];
                p.merge.status = "clean";
                touched(p);
                changed(p);
            }, 20_000);
    }

    const handlers: Record<string, (p: any) => unknown> = {
        "github.context": (p) => ((cwd = p.cwd), context()),
        "github.signIn": (p): GhSignIn => {
            cwd = p.cwd;
            setTimeout(() => {
                signedIn = true;
                emit({ type: "github.auth", cwd, signedIn: true, login: ME });
            }, 8000);
            return { signedIn: false, code: "8F2A-91CD", url: "https://github.com/login/device" };
        },
        "github.views": () => views,
        "github.saveView": (p) => (views = views.some((v) => v.id === p.view.id) ? views.map((v) => (v.id === p.view.id ? (v.builtin ? { ...v, hidden: p.view.hidden } : p.view) : v)) : [...views, p.view]),
        "github.deleteView": (p) => (views = views.filter((v) => v.id !== p.id || v.builtin)),
        "github.prs": (p) => {
            if (/\blots\b/.test(p.query)) {
                const many = Array.from({ length: 150 }, (_, i) => ({ ...summary(prs.get(124)!), number: 2400 - i, title: `Generated pull request ${2400 - i}`, updatedAt: ago((i + 1) * HOUR) }));
                return page(many, p, 2345);
            }
            const all = [...prs.values()]
                .filter((x) =>
                    matches(
                        p.query,
                        x,
                        (v) => (v === "open" ? x.state === "open" || x.state === "draft" : v === "closed" ? x.state === "closed" || x.state === "merged" : v === "merged" ? x.state === "merged" : v === "draft" ? x.state === "draft" : undefined),
                        (k, v) => (k === "review-requested" ? x.reviewers.some((r) => r.requested && r.actor.login === v) : k === "base" ? x.base.ref === v : k === "head" ? x.head.ref === v : k === "assignee" ? x.assignees.some((a) => a.login === v) : undefined),
                    ),
                )
                .sort((a, b) => b.updatedAt - a.updatedAt)
                .map(summary);
            return page(all, p);
        },
        "github.pr": (p) => out(pr(p.number)),
        "github.prCommits": (p): GhPrCommit[] => pr(p.number).timeline.flatMap((i) => (i.kind === "commits" ? i.commits : [])),
        "github.prDiff": (p) => {
            const x = pr(p.number);
            if (p.range?.kind === "since" && x.pushes > 2) refuse("That version is gone.", "stale");
            return diffOf(x, p);
        },
        "github.prWatch": (p) => {
            if (p.on) (watched.add(p.number), liven(pr(p.number)));
            else watched.delete(p.number);
            return null;
        },
        "github.prAction": (p) => {
            const x = pr(p.number);
            const kept = prAct(x, p.action);
            return kept ? { ...out(x), branchKept: true } : out(x);
        },
        "github.prViewed": (p) => {
            const x = pr(p.number);
            x.viewed[p.path] = p.viewed ? "viewed" : "unviewed";
            return { path: p.path, viewed: x.viewed[p.path] };
        },
        "github.checkLog": (p) => {
            for (const x of prs.values()) {
                const c = x.checks.items.find((i) => i.id === p.check);
                if (c) return logOf(c);
            }
            return refuse("The log has expired.", "not_found");
        },
        "github.candidates": (p) => PEOPLE.filter((a) => (p.kind === "reviewers" ? a.kind !== "bot" : a.kind === "user") && `${a.login} ${a.name ?? ""}`.toLowerCase().includes(String(p.query).toLowerCase())).map((a, i) => (p.kind === "reviewers" && i < 2 && !p.query ? { ...a, suggested: true } : a)),
        "github.labels": (p) => LABELS.filter((l) => l.name.includes(String(p.query ?? "").toLowerCase())),
        "github.milestones": () => MILESTONES,
        "github.guide": (p): GhGuideState => {
            const x = pr(p.number);
            const g = guides.get(x.number);
            if (mode === "no-model" && !modelSet) return { status: "failed", error: { code: "no_model", message: "Choose a model in Settings to write guides." } };
            return g ?? { status: "none", model: "mock:mock-opus" };
        },
        "github.writeGuide": (p): GhGuideState => {
            const x = pr(p.number);
            if (mode === "no-model" && !modelSet) return { status: "failed", error: { code: "no_model", message: "Choose a model in Settings to write guides." } };
            writing.get(x.number)?.stop();
            const was = guides.get(x.number);
            const startedAt = Date.now();
            const partial: GhGuideStop[] = [];
            let stopped = false;
            const base: GhGuideState = { status: "writing", startedAt, model: "mock:mock-opus", partial, guide: was?.guide, stale: was?.stale };
            guides.set(x.number, base);
            const next = (i: number) => {
                if (stopped) return;
                if (i >= STOPS.length) return void (writing.delete(x.number), guideEvent(x, { status: "ready", model: "mock:mock-opus", guide: guideFor(x, [...partial]) }));
                // Its own places where the pull request has those files; else one of its own, further down each stop
                // (so a long one's stops reach the files that aren't drawn until they're gone to).
                const own = STOPS[i]!.spots.filter((s) => x.files.some((f) => f.path === s.path));
                const far = x.files[Math.min(x.files.length - 1, Math.round(((i + 1) * (x.files.length - 1)) / STOPS.length))];
                // (A long one's files are read in part, some of them.)
                const cut = x.files.length > 100 && i % 2 === 0 && i < 4 ? { partly: true as const } : {};
                partial.push({ ...STOPS[i]!, id: `s${i + 1}`, spots: own.length || !far ? own : [{ path: far.path, start: 2, end: 3, ...cut }] });
                guideEvent(x, { ...base, partial: [...partial] });
                setTimeout(() => next(i + 1), 1300);
            };
            setTimeout(() => next(0), 1200);
            writing.set(x.number, {
                stop: () => {
                    stopped = true;
                    writing.delete(x.number);
                    guideEvent(x, { status: "failed", model: "mock:mock-opus", partial: [...partial], error: { code: "cancelled", message: "Stopped." } });
                },
            });
            return base;
        },
        "github.cancelGuide": (p) => (writing.get(p.number)?.stop(), null),
        "github.issues": (p) => {
            const all = [...issues.values()]
                .filter((x) => matches(p.query, x, (v) => (v === "open" || v === "closed" ? x.state === v : undefined), (k, v) => (k === "assignee" ? x.assignees.some((a) => a.login === v) : k === "reason" ? x.reason === v.replace(/"/g, "").replace(" ", "_") : undefined)))
                .sort((a, b) => b.updatedAt - a.updatedAt)
                .map(issueSummary);
            return page(all, p);
        },
        "github.issue": (p) => structuredClone({ ...issue(p.number), fetchedAt: Date.now() }),
        "github.createIssue": (p: GhNewIssue) => {
            if (/\bfail\b/i.test(p.title)) refuse("GitHub refused it: the demo refuses anything with “fail” in it.");
            const n = Math.max(...issues.keys(), ...prs.keys()) + 1;
            const made: Issue = { ...issue(52), id: `I_${n}`, number: n, url: `https://github.com/${REPO}/issues/${n}`, title: p.title, body: p.body ?? "", author: ME, createdAt: Date.now(), updatedAt: Date.now(), state: "open", reason: undefined, labels: (p.labels ?? []).map((l) => LABELS.find((x) => x.name === l) ?? { name: l, color: "ededed" }), assignees: (p.assignees ?? []).map(person), milestone: MILESTONES.find((m) => m.number === p.milestone), reactions: [], linkedPrs: [], timeline: [], duplicateOf: undefined };
            issues.set(n, made);
            return structuredClone(made);
        },
        "github.issueAction": (p) => {
            const x = issue(p.number);
            issueAct(x, p.action);
            return structuredClone({ ...x, fetchedAt: Date.now() });
        },
        "github.issueTemplates": () => FORMS,
        "github.issueWorktree": (p) => ({ path: cwd, branch: `dana/${p.number}-${issue(p.number).title.toLowerCase().replace(/[^a-z0-9]+/g, "-").split("-").slice(0, 4).join("-")}`, issue: { number: p.number, title: issue(p.number).title, url: issue(p.number).url } }),
    };

    return {
        async call(method, params) {
            const run = handlers[method];
            if (!run) throw refusal(`Unknown method ${method}`, "invalid");
            // Reads take a moment, as GitHub's do; the views are this computer's own.
            await wait(method === "github.views" || method === "github.prWatch" ? 0 : method === "github.prDiff" ? 260 : 180);
            reads++;
            if (mode === "offline" && reads > 3 && method !== "github.views" && method !== "github.prWatch") throw refusal("Couldn't reach GitHub.", "network");
            if (mode === "read-only" && (method === "github.prAction" || method === "github.issueAction")) throw refusal("You can see this, not change it.", "no_access");
            const result = run(params ?? {});
            if (mode === "read-only" && result && typeof result === "object" && "viewer" in result) {
                const v = (result as GhPrDetail).viewer as unknown as Record<string, unknown>;
                for (const k of Object.keys(v)) if (k.startsWith("can")) v[k] = false;
                if ((result as GhPrDetail).merge) (result as GhPrDetail).merge.blockers = ["no_permission"];
            }
            return result;
        },
        onEvent(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
    };
}
