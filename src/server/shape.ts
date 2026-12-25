// What a block has to be to be shown: the windows check what the server sends, and the server what it reads back of
// what it showed. Pure, as timeline.ts is.

import type { Block, Interaction, SessionSearchHit } from "./protocol";
import { fits, whole, type Fields, type Needed, type ShapeOf, type Test } from "../util/shape";
export * from "../util/shape";

/** What each kind of block is drawn from. One not known here (a newer server's) is drawn by nothing. */
const BLOCKS: { [T in Block["t"]]: Needed<Extract<Block, { t: T }>, "t"> } = {
    text: { text: "string" },
    thinking: { text: "string" },
    tool: { name: "string", title: "string", status: "string", "summary?": "string", "output?": "string", "progress?": "string", "sub?": { tools: [(v) => BLOCK(v)] }, "answers?": ["object"], "imageKeys?": ["string"] },
    notice: { text: "string", "details?": ["string"] },
    compact: { summary: "string" },
    imported: { source: "string" },
    shell: { command: "string", output: "string" },
    peer: { from: { title: "string" }, text: "string" },
};
export const BLOCK: Test = (v) => fits(v, { t: "string", id: "string" }) && whole(v as Fields, (v as Fields).t, BLOCKS);

/** What each kind of thing the user is asked is drawn from, as BLOCKS. */
const ASKS: { [K in Interaction["kind"]]: Needed<Extract<Interaction, { kind: K }>, "kind"> } = {
    permission: { title: "string", options: [{ id: "string", label: "string" }], "hosts?": ["string"], "secrets?": ["string"] },
    question: { question: "string", options: [{ label: "string" }] },
    plan: { plan: "string" },
    secret: { name: "string", purpose: "string" },
    signin: { step: "string", "rows?": ["object"] },
    confirm: { title: "string", yes: "string", no: "string", "facts?": [["string"]], "commands?": ["string"] },
};
export const ASK: Test = (v) => fits(v, { id: "string", kind: "string" }) && whole(v as Fields, (v as Fields).kind, ASKS);

/** Where a match is in its text. */
export const RANGE: Test = (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n >= 0);
/** A search's hit as a window shows one: every field it reads. One from another machine that isn't is left out. */
export const HIT = {
    id: "string", title: "string", cwd: "string", projectName: "string", snippet: "string", seg: "number", index: "number", archived: "boolean",
    // A time a date can be made of.
    at: (v: unknown) => typeof v === "number" && !Number.isNaN(new Date(v).getTime()),
    role: (v: unknown) => v === "user" || v === "assistant",
    "match?": RANGE,
} satisfies ShapeOf<SessionSearchHit>;
