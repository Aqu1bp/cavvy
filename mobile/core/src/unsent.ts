// A message written with no connection: it stands at the end of its conversation, said to be waiting, and goes once the
// connection is back and the conversation is as it was when it was written. Until then it can be taken back. One the
// connection was lost over is sent again under the same mark (session.send's `once`), so it's never there twice.

import { createSignal } from "solid-js";
import type { Turn } from "@shared/protocol";
import { rpc } from "../../../gui/src/state/app";

export interface Unsent {
    text: string;
    /** The mark it's sent with: a machine that has had it doesn't take it again. */
    once: string;
    /** The conversation's last turn as it was written, and when that began. */
    after?: { id: string; at?: number };
    /** When it was written. */
    at: number;
    /** It may have got there: the connection went before that was said, this many times. */
    maybe?: number;
}

const [all, setAll] = createSignal<ReadonlyMap<string, Unsent>>(new Map());
export const unsentOf = (session: string | undefined) => (session === undefined ? undefined : all().get(session));
export const wait = (session: string, u: Unsent) => void setAll((m) => new Map(m).set(session, u));
export const unwait = (session: string) => void setAll((m) => new Map([...m].filter(([s]) => s !== session)));

/** Past this it isn't sent by itself: who wrote it has likely gone on to something else. */
const STILL_MS = 15 * 60_000;

const real = (turns: readonly Turn[]) => turns.filter((t) => !t.id.startsWith("sending-"));
export const lastOf = (turns: readonly Turn[]): Unsent["after"] => { const t = real(turns).at(-1); return t && { id: t.id, at: t.startedAt }; };

/** What's to become of one, now that its conversation is as its machine has it. */
export function fate(u: Unsent, turns: readonly Turn[], queued: readonly string[], asks: boolean, now = Date.now()): "send" | "there" | "back" {
    const is = (t: string | undefined) => t?.trim() === u.text.trim();
    const list = real(turns), at = u.after ? list.findIndex((t) => t.id === u.after!.id || (u.after!.at !== undefined && t.startedAt === u.after!.at)) : -1;
    // Its place isn't among those here (an older one, or the conversation was rewound past it).
    const lost = Boolean(u.after) && at < 0;
    const since = lost ? list.slice(-1) : list.slice(at + 1);
    if (u.maybe && (since.some((t) => is(t.prompt?.text)) || queued.some(is))) return "there";
    return lost || since.length || asks || (u.maybe ?? 0) > 5 || now - u.at > STILL_MS ? "back" : "send";
}

/** The mark of the message on its way to each session. */
const marks = new Map<string, Unsent>();
/** `fn` sends `u` to `session`: with its mark. */
export async function marked<T>(session: string, u: Unsent, fn: () => Promise<T>): Promise<T> {
    marks.set(session, u);
    try {
        return await fn();
    } finally {
        if (marks.get(session) === u) marks.delete(session);
    }
}
const usual = rpc.route;
rpc.route = (method, params) => {
    const p = params as { id?: string; text?: string } | undefined;
    const u = method === "session.send" && p?.id !== undefined ? marks.get(p.id) : undefined;
    return usual?.(method, u && u.text === p!.text ? { ...p, once: u.once } : params);
};
