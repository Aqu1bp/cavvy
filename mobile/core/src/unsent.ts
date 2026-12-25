// A message written with no connection: it stands at the end of its conversation, said to be waiting, and goes once the
// connection is back and the conversation is as it was when it was written. Until then it can be taken back. One the
// connection was lost over may have got there: its machine is asked by the message's mark (session.send's `once`), and
// where nobody knows it goes back in the box, never out a second time.

import { createSignal } from "solid-js";
import type { FollowUpMode, Turn } from "@shared/protocol";
import { rpc } from "../../../gui/src/state/app";

export interface Unsent {
    text: string;
    /** The mark it's sent with: a machine that has had it doesn't take it again. */
    once: string;
    /** The conversation's last turn as it was written, and when that began. */
    after?: { id: string; at?: number };
    /** When it was written. */
    at: number;
    /** What it does if the agent is still at work, as it was written. */
    mode?: FollowUpMode;
    /** The machine it was written for: another may have a session of the same id. */
    on?: string;
    /** It was sent, and the connection went before it was said to have come: to which run of the session (`epoch`), and how often. */
    maybe?: { epoch?: string; times: number };
}

const [all, setAll] = createSignal<ReadonlyMap<string, Unsent>>(new Map());
export const unsentOf = (session: string | undefined) => (session === undefined ? undefined : all().get(session));
export const wait = (session: string, u: Unsent) => void setAll((m) => new Map(m).set(session, u));
export const unwait = (session: string) => void setAll((m) => new Map([...m].filter(([s]) => s !== session)));

/** Past this it isn't sent by itself: who wrote it has likely gone on to something else. */
const STILL_MS = 15 * 60_000;

const real = (turns: readonly Turn[]) => turns.filter((t) => !t.id.startsWith("sending-"));
export const lastOf = (turns: readonly Turn[]): Unsent["after"] => { const t = real(turns).at(-1); return t && { id: t.id, at: t.startedAt }; };

/** The turns since it was written; undefined when its place isn't among those here (the conversation was rewound past it, say). */
function since(u: Unsent, turns: readonly Turn[]): Turn[] | undefined {
    const list = real(turns);
    if (!u.after) return list;
    const at = list.findIndex((t) => t.id === u.after!.id || (u.after!.at !== undefined && t.startedAt === u.after!.at));
    return at < 0 ? undefined : list.slice(at + 1);
}
/** Whether it may go by itself, now that its conversation is as its machine has it. The machine says no too, if that changes meanwhile (`after`). */
export const still = (u: Unsent, turns: readonly Turn[], asks: boolean, now = Date.now()) => since(u, turns)?.length === 0 && !asks && (u.maybe?.times ?? 0) <= 5 && now - u.at <= STILL_MS;

/** Whether one that may have got there did, as far as anyone knows. */
export async function came(session: string, u: Unsent, turns: () => readonly Turn[]): Promise<boolean | undefined> {
    const had = u.maybe?.epoch ? await rpc.call("session.had", { id: session, once: u.once, epoch: u.maybe.epoch }).catch((e) => { if ((e as { code?: string }).code === "disconnected") throw e; return {} as { had?: boolean }; }) : {};
    // Nobody knows (the machine's Cavvy started anew, or is from before marks): it's seen among what came since, or it isn't.
    return had.had ?? ((since(u, turns()) ?? real(turns()).slice(-1)).some((t) => t.prompt?.text.trim() === u.text.trim()) || undefined);
}

/** What the message on its way to each session is sent with. */
const marks = new Map<string, Unsent>();
/** `fn` sends `u` to `session`: with its mark, and its place if it waited. */
export async function marked<T>(session: string, u: Unsent, fn: () => Promise<T>): Promise<T> {
    marks.set(session, u);
    try {
        return await fn();
    } finally {
        if (marks.get(session) === u) marks.delete(session);
    }
}
/** Those that waited: what's sent at once goes wherever the conversation is, as ever. */
export const waited = new WeakSet<Unsent>();
const usual = rpc.route;
rpc.route = (method, params) => {
    const p = params as { id?: string; text?: string } | undefined;
    const u = method === "session.send" && p?.id !== undefined ? marks.get(p.id) : undefined;
    return usual?.(method, u && u.text === p!.text ? { ...p, once: u.once, ...(waited.has(u) ? { after: u.after ?? null } : {}) } : params);
};
