// A web address said on one of the user's machines, opened on the phone.

import { openExternal } from "./platform";
import { ask } from "./shims";

type At = { id: string; relay?: string } | undefined;
const own = (u: URL) => /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|.+\.localhost)$/.test(u.hostname);
/** How long a sign-in's page has to call back. */
const CALLS_BACK_MS = 10 * 60_000;
/** By machine and port: a second try has its own time. */
const calls = new Map<string, ReturnType<typeof setTimeout>>();

/** One only machine `m` reaches (its own localhost) comes over the connection, on a port here. */
export async function openAt(m: At, url: string): Promise<void> {
    const u = URL.canParse(url) ? new URL(url) : undefined;
    if (!m || !u || !/^https?:$/.test(u.protocol) || !own(u)) return openExternal(url);
    const port = await ask<number>("forward", { id: m.id, relay: m.relay, port: Number(u.port) || (u.protocol === "https:" ? 443 : 80) });
    return openExternal(`${u.protocol}//localhost:${port}${u.pathname}${u.search}${u.hash}`);
}

/**
 * One a command printed in a shell on `m`. A sign-in's (`codex login`) ends by calling the command back on a port of
 * that machine's: the same port here goes there meanwhile.
 */
export async function openPrinted(m: At, url: string): Promise<void> {
    const back = URL.canParse(url) ? new URL(url).searchParams.get("redirect_uri") : null;
    const to = back && URL.canParse(back) ? new URL(back) : undefined;
    const port = to?.protocol === "http:" && own(to) ? Number(to.port) : 0;
    if (m && port) {
        const key = `${m.id}:${port}`;
        clearTimeout(calls.get(key));
        // Its page can still be read, and a code pasted, without it.
        await ask("forward", { id: m.id, relay: m.relay, port, local: port }).catch(() => undefined);
        clearTimeout(calls.get(key));
        calls.set(key, setTimeout(() => (calls.delete(key), void ask("unforward", { id: m.id, port }).catch(() => undefined)), CALLS_BACK_MS));
    }
    return openAt(m, url);
}
