
import { BrowserError } from "../../browser/page";
import type { SimulatorInput } from "../protocol";
import { SimulatorError } from "../../simulator/simctl";
import { isInside } from "../../util/files";
import { statSync, realpathSync } from "fs";
import { join, resolve } from "path";
import { homedir } from "os";
import { RpcError } from "../../util/rpc-error";

export function str(v: unknown, name: string): string {
    if (typeof v !== "string") throw new RpcError(`${name} must be a string`);
    return v;
}

/** A bounded string without NUL, which no argument or path can carry. */
export function text(v: unknown, name: string, max: number): string {
    const s = str(v, name);
    if (s.length > max) throw new RpcError(`${name} is too long`, "invalid");
    if (s.includes("\0")) throw new RpcError(`${name} can't contain NUL`, "invalid");
    return s;
}

export function optText(v: unknown, name: string, max: number): string | undefined {
    return v === undefined || v === null || v === "" ? undefined : text(v, name, max);
}

export function optStr(v: unknown): string | undefined {
    return typeof v === "string" && v ? v : undefined;
}

/** Which one, where none is all of them (or the last): only when it's left out, not when it can't be read. */
export function optId(v: unknown, name: string): string | undefined {
    if (v !== undefined && (typeof v !== "string" || !v)) throw new RpcError(`${name} must be a non-empty string`, "invalid");
    return v;
}

export function num(v: unknown, d: number): number {
    return typeof v === "number" && Number.isFinite(v) ? v : d;
}

/** A yes or no as one: "false" isn't false, and what's asked for isn't guessed. */
export function flag(v: unknown, name: string): boolean {
    if (typeof v !== "boolean") throw new RpcError(`${name} must be true or false`, "invalid");
    return v;
}

/** A port to listen on or reach. */
export function port(v: unknown): number {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 65535) throw new RpcError("port must be a port's number", "invalid");
    return v;
}

/** A number that may be left out; undefined for anything else, NaN and Infinity included. */
export function optNum(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** The fingerprints a window sends back as the user's yes to an unknown host's key. */
export function fingerprints(v: unknown): string[] | undefined {
    return Array.isArray(v) && v.length > 0 && v.length <= 8 && v.every((x) => typeof x === "string" && x.length <= 200) ? (v as string[]) : undefined;
}

export function expandHome(p: string): string {
    return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

export function isDir(p: string): boolean {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
}

/** `cwd` is `dir` or inside it, as written or with symlinks resolved. */
export function within(dir: string): (cwd: string) => boolean {
    return (cwd) => isInside(resolve(cwd), resolve(dir)) || isInside(realPath(cwd), realPath(dir));
}

export function realPath(p: string): string {
    try {
        return realpathSync(p);
    } catch {
        return resolve(p);
    }
}

/** A simulator call whose refusal (none running, Xcode missing) is for the window to show. */
export async function simulatorCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e) {
        throw e instanceof SimulatorError ? new RpcError(e.message, "simulator") : e;
    }
}

/** What the Simulator pane sent, checked; undefined when it isn't an input. */
export function parseSimulatorInput(v: unknown): SimulatorInput | undefined {
    if (!v || typeof v !== "object") return undefined;
    const i = v as Record<string, unknown>;
    const fraction = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
    switch (i.kind) {
        case "touch":
            return (i.phase === "down" || i.phase === "move" || i.phase === "up" || i.phase === "tap") && fraction(i.x) && fraction(i.y) ? { kind: "touch", phase: i.phase, x: i.x as number, y: i.y as number } : undefined;
        case "key":
            return typeof i.code === "string" && i.code.length <= 32 && typeof i.down === "boolean" ? { kind: "key", code: i.code, down: i.down } : undefined;
        case "button":
            return i.name === "home" || i.name === "lock" ? { kind: "button", name: i.name } : undefined;
        case "text":
            return typeof i.text === "string" && i.text.length > 0 && i.text.length <= 10_000 ? { kind: "text", text: i.text } : undefined;
        default:
            return undefined;
    }
}

/** A browser call whose refusal (not an address, no such tab) is for the window to show. */
export async function browserCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e) {
        throw e instanceof BrowserError ? new RpcError(e.message, "browser") : e;
    }
}

/** `v` is one of `list`: a mode, a scope, an action. */
export function oneOf<const T>(v: unknown, list: readonly T[]): v is T {
    return (list as readonly unknown[]).includes(v);
}

/** A whole number. */
export function isInt(v: unknown): v is number {
    return Number.isSafeInteger(v);
}

/** A list of text; undefined for anything else, or a list with anything else in it. */
export function strings(v: unknown): string[] | undefined {
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;
}

/** The fields of an object sent as a parameter, each still to be checked; undefined for anything else. */
export function fields(v: unknown): Readonly<Record<string, unknown>> | undefined {
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** A yes or no that may be left out; anything else is refused. */
export function optBool(v: unknown, name: string): boolean | undefined {
    if (v !== undefined && typeof v !== "boolean") throw new RpcError(`${name} must be a boolean`, "invalid");
    return v;
}

/** A count or an index that may be left out; anything else is refused as not `what`. */
export function optCount(v: unknown, name: string, what: string): number | undefined {
    if (v !== undefined && (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)) throw new RpcError(`${name} must be ${what}`, "invalid");
    return v;
}
