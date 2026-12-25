// What the server answers a call with, checked before its caller goes through it (rpc.ts). The protocol's types say what each
// answer has; the compiler holds the names here to them, so a call added there is added here.
import type { FileDiff, GitBranchEntry, GitFileDiff, GitLogEntry, Method, ProviderModels, ResultOf, ServersTrash, TrashedSessionSummary } from "@shared/protocol";
import { BLOCK, DIFF, fits, HIT, isObject, RANGE, TEXT, THINGS, WORDS, type Fields, type Shape, type ShapeOf, type Test } from "@shared/shape";
import { AGENT, BROWSER, LENT, LIMITS, MACHINE, PHONES, RESUMED, ROW, SERVED, SIMULATOR, SNAPSHOT, steps, TURN, UPDATE } from "./server-message";

const MODELS = { provider: TEXT, models: [{ ref: TEXT, id: TEXT, name: TEXT }] } satisfies ShapeOf<ProviderModels>;
const BRANCHES = [{ name: TEXT, "worktree?": TEXT }] satisfies ShapeOf<GitBranchEntry[]>;
const COMMIT = { sha: TEXT, subject: TEXT, author: TEXT } satisfies ShapeOf<GitLogEntry>;
const FILES = [{ ...DIFF, "pieces?": [{ label: TEXT, hunks: "number" }] }] satisfies ShapeOf<GitFileDiff[]>;
const TRASHED = { id: TEXT, title: TEXT } satisfies ShapeOf<TrashedSessionSummary>;
const FAR_TRASH = { rows: [TRASHED], silent: WORDS } satisfies ShapeOf<ServersTrash>;
/** Or nothing, where that's an answer too. */
const orNone = (shape: Shape): Test => (v) => v === null || v === undefined || fits(v, shape);

/** Done (`done`: and whether the worktree went), or what the user is asked about first: the ignored files that would go. */
const doneOrAsked = (done: string): Test => (v) => isObject(v) && fits(v, { [done]: "boolean", ...(v[done] ? { removed: "boolean" } : { ignored: WORDS, total: "number", confirm: TEXT }) });

/** Answers looked into further, and those that are more than one kind of thing. */
const ANSWERS = {
    "session.open": (v: unknown) => isObject(v) && ("resumed" in v ? v.resumed === true && fits(v, RESUMED) && steps(v.ops as unknown[]) : fits(v, SNAPSHOT)),
    "session.create": SNAPSHOT,
    "session.fork": SNAPSHOT,
    "cliSessions.import": SNAPSHOT,
    "session.turns": { turns: [TURN], "agents?": [AGENT] },
    "session.turn": orNone({ turn: TURN, agents: [AGENT] }),
    "session.agent": orNone(AGENT),
    "session.agentList": [AGENT],
    "session.block": orNone(BLOCK),
    "session.archive": orNone(doneOrAsked("archived")),
    "projects.removeWorktree": doneOrAsked("removed"),
    "session.delete": orNone("object"),
    "session.rewindCanUndo": "boolean",
    "session.askSignIn": TEXT,
    "sessions.list": [ROW],
    "sessions.lists": { sessions: [ROW], archived: [ROW] },
    "sessions.trash": (v: unknown) => fits(v, Array.isArray(v) ? [TRASHED] : FAR_TRASH),
    "sessions.search": { hits: "array" },
    "fs.search": { matches: "number", files: [{ path: TEXT, hits: [{ line: "number", preview: { text: TEXT, ranges: [RANGE] } }] }] },
    "models.list": [MODELS],
    "limits.get": [LIMITS],
    "served.get": [SERVED],
    "fs.exists": [(v: unknown) => v === null || typeof v === "string"],
    "offers.asking": [{ sessionId: TEXT, lent: LENT }],
    "offers.session": LENT,
    "offers.moveBrowser": { id: TEXT, state: BROWSER },
    "projects.browserMove": orNone({ state: BROWSER }),
    "browser.state": BROWSER,
    "browser.watch": BROWSER,
    "browser.command": BROWSER,
    "simulator.state": SIMULATOR,
    "simulator.watch": SIMULATOR,
    "simulator.command": SIMULATOR,
    "phones.state": PHONES,
    "phones.showCode": PHONES,
    "app.update.get": UPDATE,
    "app.update.check": UPDATE,
    "app.update.start": UPDATE,
    "servers.overview": { machines: [MACHINE] },
    "servers.relay": orNone("object"),
    "peers.read": orNone("object"),
    "sync.files": orNone("object"),
    "plugins.logo": orNone("object"),
} satisfies { [M in Method]?: null extends ResultOf<M> ? Test : ShapeOf<ResultOf<M>> };

type Kind<R> = [R] extends [readonly (infer E)[]] ? ([E] extends [object] ? "things" : "words") : [NonNullable<R>] extends [never] ? "nothing" : unknown extends R ? "nothing" : [R] extends [object] ? ([Extract<R, readonly unknown[]>] extends [never] ? "object" : "other") : "other";
type Of<K> = { [M in Method]: M extends keyof typeof ANSWERS ? never : Kind<ResultOf<M>> extends K ? M : never }[Method];
type Names<S extends string, Found = never> = S extends `${infer A} ${infer B}` ? Names<B, Found | A> : Found | S;
type In<T extends Record<string, string>> = { [K in keyof T & string]: `${K}.${Names<T[K]>}` }[keyof T & string];
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** The rest: a list of things, one of words, an object (so are those with LISTS below). Any other is answered with nothing anyone reads. */
const OF_THINGS = "accounts.list commands.list github.views peers.list projects.recent projects.suggested projects.worktrees providers.list session.mcpResources session.rewindTargets session.worktrees suggestions.find terminal.list themes.list";
const OF_WORDS = "fs.children fs.mentions";
const OBJECT = {
    accounts: "add",
    providers: "setKey connectCli install addInstance",
    keybindings: "get create",
    themes: "remove",
    settings: "get update",
    browser: "typing find",
    computer: "access",
    fs: "mkdir open image document read",
    git: "sync fetch pull switch createBranch prWorktree",
    session: "gitPublishInfo gitPublish gitPrState gitCommit gitPrText gitBranchName gitCommitMessage mcpApprove mcpSignIn sideChat reopenSideChat archiveOffer regenerateTitle export toolOutput toolImage send planInfo implementPlan savePlan stopBackground stopAgent schedule sendQueuedNow moveQueued suggestionCard suggestion",
    github: "kept checkLog createIssue guide",
    mcp: "callback",
    phones: "allow",
    projects: "suggestBranch browser createWorktree",
    sync: "apply",
    servers: "add copy connect update",
    suggestions: "sort",
    tasks: "start",
    terminal: "open attach",
    scripts: "save run setupInfo",
} as const;
/** All of them, and no other: a `false` here is a name missing or too many (the last: an answer of another kind, for ANSWERS). */
export const NAMED: [Same<Names<typeof OF_THINGS>, Of<"things">>, Same<Names<typeof OF_WORDS>, Of<"words">>, Same<In<typeof OBJECT> | "hello", Exclude<Of<"object">, WithLists>>, Same<Of<"other">, never>] = [true, true, true, true];

const GIT_CHANGES = "&files $allNames? turns? $notes? $bases baseTokens? places? others?";
/** The lists in an answer, or in each of a list of them ("$": of text; "&": of diffs; "?": not always there). */
const LISTS = {
    providers: { removeKey: "$reset", updateInstance: "$reset", removeInstance: "$reset" },
    server: { lag: "worst", memory: "types?", unsaved: "sessions" },
    themes: { list: "$problems?" },
    plugins: { list: "marketplaces plugins", action: "marketplaces plugins" },
    fs: { dirs: "$dirs", files: "$paths" },
    editors: { list: "editors" },
    session: {
        changes: "&files",
        gitChanges: GIT_CHANGES,
        gitLog: "commits",
        worktrees: "agents?",
        mcp: "servers",
        mcpReject: "servers",
        mcpRevoke: "servers",
        mcpReconnect: "servers",
        mcpSignOut: "servers",
        rewindTargets: "$backends?",
        rewindPlan: "restore skipped $backends?",
        rewind: "$restored failed images? files?",
        rewindUndo: "$restored failed",
        find: "matches",
        promptImages: "images",
        dequeue: "images? files?",
    },
    git: { branches: "local remote", changes: GIT_CHANGES, pullRequests: "prs" },
    github: {
        list: "pulls? issues?",
        pull: "reviewers assignees checkRuns threads events issues stack labels",
        files: "&files",
        issue: "events labels assignees pulls",
        choices: "$people labels",
        act: "moved?",
    },
    projects: {
        recent: "$needsTrust",
        inspect: "$needsTrust",
        suggested: "$from",
        trust: "$needsTrust",
        remember: "$needsTrust",
    },
    runs: { start: "results" },
    sync: { state: "$missingClis needsSignIn" },
    servers: { list: "servers", sync: "results", check: "clis" },
    cliSessions: { list: "sources sessions" },
    suggestions: { list: "rows $silent sorting?" },
    scripts: { list: "scripts", reorder: "scripts" },
    usage: { summary: "rows sources accounts series buckets limits $uncounted? $waiting?" },
} as const;
type ListsOf<R> = [R] extends [readonly (infer E)[]] ? ListsOf<E> : ListsIn<R, keyof R>;
/** `Always`: what each kind of answer has, where there's more than one. */
type ListsIn<R, Always> = R extends object ? { [K in keyof R & string]-?: NonNullable<R[K]> extends readonly (infer E)[] ? `${[E] extends [string] ? "$" : [E] extends [Pick<FileDiff, "path" | "hunks">] ? "&" : ""}${K}${undefined extends R[K] ? "?" : K extends Always ? "" : "?"}` : never }[keyof R & string] : never;
type WithLists = { [N in keyof typeof LISTS]: `${N}.${keyof (typeof LISTS)[N] & string}` }[keyof typeof LISTS];
type Named<M> = M extends `${infer N}.${infer K}` ? (typeof LISTS)[N & keyof typeof LISTS][K & keyof (typeof LISTS)[N & keyof typeof LISTS]] : never;
type Unlisted = { [M in Method]: M extends keyof typeof ANSWERS ? never : Same<M extends WithLists ? Names<Named<M> & string> : never, ListsOf<ResultOf<M>>> extends true ? never : M }[Method];
/** As NAMED, for them: the names of calls whose lists are missing here, or too many. */
export const LISTED: Same<Unlisted, never> = true;
/** What the ones of neither text nor things hold, or more of what things there are. */
const HOLDS: Record<string, Shape> = { commits: [COMMIT], local: BRANCHES, remote: BRANCHES, baseTokens: "array", moved: ["number"], types: "array", limits: [LIMITS] };

const kinds = new Map<string, Shape>([["hello", "object"]]);
for (const m of OF_THINGS.split(" ")) kinds.set(m, THINGS);
for (const m of OF_WORDS.split(" ")) kinds.set(m, WORDS);
for (const [of, names] of Object.entries(OBJECT)) for (const n of names.split(" ")) kinds.set(`${of}.${n}`, "object");

/** An answer (or one of a list of them) with the lists it's to have: one left out, by an older server, is empty. */
function withLists(o: Fields, names: string): Fields | undefined {
    let out = o;
    // The commit a diff is of (only a diff's answer has one).
    if (o.commit && !fits(o.commit, COMMIT)) return undefined;
    for (const n of names.split(" ")) {
        const name = n.replace(/\W/g, "");
        const v = o[name];
        if (v === undefined || v === null) {
            if (!n.endsWith("?")) out = { ...out, [name]: [] };
        } else if (!fits(v, n[0] === "$" ? WORDS : n[0] === "&" ? FILES : HOLDS[name] ?? THINGS)) return undefined;
    }
    return out;
}

/** What `method` was answered with, as its callers go through it; undefined if it isn't that. */
export function answered(method: Method, result: unknown): { result: unknown } | undefined {
    const [of, call] = method.split(".") as [string, string];
    const names = (LISTS as Record<string, Record<string, string>>)[of]?.[call];
    const shape = (ANSWERS as Partial<Record<Method, Shape>>)[method] ?? kinds.get(method) ?? (names && "object");
    if (shape && !fits(result, shape)) return undefined;
    // Its good hits, whatever else another machine sent with them.
    if (method === "sessions.search") return { result: { ...(result as Fields), hits: (result as { hits: unknown[] }).hits.filter((h) => fits(h, HIT)) } };
    if (!names) return { result };
    const got = (Array.isArray(result) ? result : [result]).map((o) => withLists(o, names));
    return got.includes(undefined) ? undefined : { result: Array.isArray(result) ? got : got[0] };
}

/** Whether an answer to `method` is what its callers go through. */
export const answers = (method: Method, result: unknown): boolean => answered(method, result) !== undefined;
