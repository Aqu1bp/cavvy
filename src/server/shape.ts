// What a block has to be to be shown: the windows check what the server sends, and the server what it reads back of
// what it showed. Pure, as timeline.ts is.

import type { AnsweredQuestion, Block, FileDiff, Interaction, SessionSearchHit, StoppedTask } from "./protocol";
import { fits, TEXT, texts, whole, WORDS, type Fields, type Needed, type ShapeOf, type Test } from "../util/shape";
export * from "../util/shape";

const SAID: { text: typeof TEXT } = { text: TEXT };
export const SENDER: { id: typeof TEXT; title: typeof TEXT } = { id: TEXT, title: TEXT };
/** Written out rather than as a shape: a diff has thousands. */
const LINE: Test = (v) => typeof (v as Fields | null)?.text === TEXT;
export const DIFF = { path: TEXT, hunks: [{ lines: [LINE] }] } satisfies ShapeOf<FileDiff>;
const ANSWER = { question: TEXT, answer: TEXT } satisfies ShapeOf<AnsweredQuestion>;
const STOPPED = [{ label: TEXT }] satisfies ShapeOf<StoppedTask[]>;
/** What each kind of block is drawn from. One not known here (a newer server's) is drawn by nothing. */
export const BLOCKS: { [T in Block["t"]]: Needed<Extract<Block, { t: T }>, "t"> } = {
    text: SAID,
    thinking: SAID,
    tool: { name: TEXT, title: TEXT, status: TEXT, ...texts("summary", "output", "progress", "approval"), "sub?": { tools: [(v) => BLOCK(v)] }, "answers?": [ANSWER], "imageKeys?": WORDS, "diff?": DIFF, "job?": { label: TEXT } },
    notice: { text: TEXT, "details?": WORDS, "answered?": ANSWER, "account?": { name: TEXT, "stopped?": STOPPED }, "stopped?": { tasks: STOPPED }, "limit?": { name: TEXT } },
    compact: { summary: TEXT },
    imported: { source: TEXT },
    shell: { command: TEXT, output: TEXT },
    peer: { from: SENDER, text: TEXT },
};
export const BLOCK: Test = (v) => fits(v, { t: TEXT, id: TEXT }) && whole(v as Fields, (v as Fields).t, BLOCKS);

const FACT: Test = (v) => fits(v, [TEXT]) && (v as unknown[]).length === 2;
/** What each kind of thing the user is asked is drawn from, as BLOCKS, and every text it can have: what's answered is what it says. */
const ASKS: { [K in Interaction["kind"]]: Needed<Extract<Interaction, { kind: K }>, "kind"> } = {
    permission: { toolName: TEXT, title: TEXT, heading: TEXT, options: [{ id: TEXT, label: TEXT, "short?": TEXT }], "hosts?": WORDS, "secrets?": WORDS, "diff?": DIFF,
        ...texts("category", "where", "command", "description", "path", "url", "json", "preview", "summary", "reason", "classifierReason", "plain", "plainLabel", "agentLabel", "agentId") },
    question: { question: TEXT, options: [{ label: TEXT, "description?": TEXT }] },
    plan: { plan: TEXT },
    secret: { name: TEXT, purpose: TEXT },
    signin: { step: TEXT, "rows?": [{ target: TEXT, name: TEXT, state: TEXT, "who?": TEXT }], ...texts("machine", "target", "name", "warning", "url", "site", "code", "tokenUrl", "term", "command", "error") },
    confirm: { title: TEXT, yes: TEXT, no: TEXT, "other?": TEXT, "facts?": [FACT], "commands?": WORDS },
};
export const ASK: Test = (v) => fits(v, { id: TEXT, kind: TEXT, "toolId?": TEXT }) && whole(v as Fields, (v as Fields).kind, ASKS);

/** Where a match is in its text, or how big an image is. */
export const RANGE: Test = (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n >= 0);
/** A search's hit as a window shows one: every field it reads. One from another machine that isn't is left out. */
export const HIT = {
    id: TEXT, title: TEXT, cwd: TEXT, projectName: TEXT, snippet: TEXT, seg: "number", index: "number", archived: "boolean",
    // A time a date can be made of.
    at: (v: unknown) => typeof v === "number" && !Number.isNaN(new Date(v).getTime()),
    role: (v: unknown) => v === "user" || v === "assistant",
    "match?": RANGE,
} satisfies ShapeOf<SessionSearchHit>;
