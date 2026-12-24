// A web address said on one of the user's machines, opened on the phone.

import { openExternal } from "./platform";
import { ask } from "./shims";

/** One only machine `m` reaches (its own localhost) comes over the connection, on a port here. */
export async function openAt(m: { id: string; relay?: string } | undefined, url: string): Promise<void> {
    const u = URL.canParse(url) ? new URL(url) : undefined;
    if (!m || u?.protocol !== "http:" || !/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|.+\.localhost)$/.test(u.hostname)) return openExternal(url);
    const port = await ask<number>("forward", { id: m.id, relay: m.relay, port: Number(u.port) || 80 });
    return openExternal(`http://localhost:${port}${u.pathname}${u.search}${u.hash}`);
}
