// What's taken out of text that's kept or copied to describe a failure, besides secrets (redact.ts): whose
// computer it happened on. Shared with the window (gui/src/lib/render-error.ts), so no platform imports here.

import { redact } from "./redact";

/** A home folder in a path, whoever's: "~". */
export function scrubPaths(text: string): string {
    return text.replace(/\/(?:Users|home)\/[^/\s]+/g, "~").replace(/[A-Z]:\\Users\\[^\\\s]+/gi, "~");
}

/** someone@somewhere: an email address, or the account an ssh connection signs in to. Not a package@1.2.3. */
const AT = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
const VERSION = /^\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9-]+)?$/;
const ADDRESS = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
/** Accounts, organizations, installations and the CLIs' own sessions are named by these. */
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** Text about a failure with no secret, home folder, email address, machine's address or account id in it. */
export function scrub(text: string): string {
    return scrubPaths(redact(text))
        .replace(AT, (all, host: string) => (VERSION.test(host) ? all : "<email>"))
        .replace(ADDRESS, (ip) => (ip.startsWith("127.") || ip === "0.0.0.0" ? ip : "<address>"))
        .replace(UUID, "<id>");
}

/**
 * What the window's console calls an error and isn't one: Chromium saying a ResizeObserver's callback changed a
 * size again and the rest waits for the next frame.
 */
export const NOT_A_PROBLEM = /^(?:Uncaught )?ResizeObserver loop/;
