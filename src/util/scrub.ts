// What's taken out of text that's kept or copied to describe a failure, besides secrets (redact.ts): whose
// computer it happened on. Shared with the window (gui/src/lib/render-error.ts), so no platform imports here.

import { redact } from "./redact";

/** A home folder in a path, whoever's: "~". */
export function scrubPaths(text: string): string {
    return text.replace(/\/(?:Users|home)\/[^/\s]+/g, "~").replace(/[A-Z]:\\Users\\[^\\\s]+/gi, "~");
}

/**
 * someone@somewhere: an email address, or the account an ssh connection signs in to (dev@buildbox). Not a
 * package@1.2.3, nor a function's name before its file in a stack as Safari writes it (render@http://…).
 */
const AT = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)(?![A-Za-z0-9-]|:\/\/)/g;
const VERSION = /^\d+(?:\.\d+){0,2}(?:-[A-Za-z0-9-]+)?$/;
const ADDRESS = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
/**
 * IPv6: written out (four groups or more: a line:column pair is two), shortened after a prefix (fe80::1,
 * 2001:db8::1) or before two groups or more (::ffff:c000:201; ::1 is this machine, and ::1:4100 a port on it).
 */
const ADDRESS6 = /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b|\b[0-9a-f]{3,4}(?::[0-9a-f]{1,4})*::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?|::(?!1:\d+\b(?!:))(?:[0-9a-f]{1,4}:)+[0-9a-f]{1,4}\b/gi;
/** IPv6 shortened before a single group (::abcd, a port after it or not), where it isn't the end of a name in code (std::fd) or this machine (::1). */
const ADDRESS6_LAST = /(^|[^\w:>\])])::(?!1\b)[0-9a-f]{1,4}\b/gi;
/**
 * Accounts, organizations, installations and the CLIs' own sessions are named by these; and by a long run of hex
 * digits, a machine's id (32) and what a window signs in to a Cavvy with, this computer's or a server's (64).
 */
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{32,}\b/gi;

/** Text about a failure with no secret, home folder, email address, machine's address or account id in it. */
export function scrub(text: string): string {
    return scrubPaths(redact(text))
        .replace(AT, (all, host: string) => (VERSION.test(host) ? all : "<email>"))
        .replace(ADDRESS, (ip) => (ip.startsWith("127.") || ip === "0.0.0.0" ? ip : "<address>"))
        .replace(ADDRESS6, "<address>")
        .replace(ADDRESS6_LAST, "$1<address>")
        .replace(UUID, "<id>");
}

/**
 * The first `max` characters of it, ending between two words, so that what's taken out of it afterwards (an
 * address, a path) isn't cut in two and missed. Secrets are taken out before: one can hold spaces.
 */
export const whole = (text: string, max: number) => (text.length > max ? text.slice(0, max).replace(/\S+$/, "") : text);

/**
 * What the window's console calls an error and isn't one: Chromium saying a ResizeObserver's callback changed a
 * size again and the rest waits for the next frame.
 */
export const NOT_A_PROBLEM = /^(?:Uncaught )?ResizeObserver loop/;
