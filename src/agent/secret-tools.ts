// Secrets for Claude Code and Codex sessions, through Cavvy MCP server.
// Their own shells send output straight to their model, so a secret never
// goes into their environment. Instead request_secret asks the user (the
// same card as RequestSecret) and run_with_secrets runs one command with
// Cavvy's own Bash, the secrets in its environment, after a permission
// check of its own, and returns the output redacted.

import type { ServerTool, ServerToolResult } from "../mcp/server";
import { redact } from "../util/redact";
import { cleanPurpose, requestSecret, secretNameError, SECRET_NAME_RULE, type SecretAsk, type SecretStore } from "./secrets";
import { MCP_SERVER_NAME } from "./delegation";

export const MAX_COMMAND = 20_000;
const MAX_TIMEOUT_MS = 600_000;

export interface SecretToolHost {
    store: SecretStore;
    ask: SecretAsk;
    /** Enforces the MCP tool's own rules before its side effects. */
    authorize?(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<ServerToolResult | undefined>;
    /** Checks the command (rules, mode, the user), then runs it with those secrets. `cli`: whose call it is. */
    run(o: { command: string; names: string[]; description?: string; timeoutMs?: number; cli?: string }, signal: AbortSignal): Promise<ServerToolResult>;
}

export const SECRET_INSTRUCTIONS = `# Secrets (${MCP_SERVER_NAME})

When a command needs a credential the user hasn't set up (an API token, a password), don't ask for it in the chat: call request_secret with the environment variable it becomes and what it's for. ${SECRET_NAME_RULE} The user types it into a masked field and you get its name back, never the value. Your own shell doesn't have it: run commands that need it with run_with_secrets, writing $NAME in the command. Each such command goes by the permission mode, as a shell command does. Its output comes back with the value replaced by [REDACTED …]; never try to print, encode or copy the value. Don't write secrets into files: the CLI's own Read or Grep can send those files straight to its model, which Cavvy can't redact. Use secrets only in the command.`;

const fail = (text: string): ServerToolResult => ({ text, isError: true });

/** Why a run_with_secrets call can't run, whatever the user would say to it. */
export function secretCallError(args: Record<string, unknown>, store: SecretStore): string | undefined {
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) return "command must be a non-empty string.";
    if (command.length > MAX_COMMAND) return `command must be at most ${MAX_COMMAND} characters.`;
    const names = args.secrets;
    if (!Array.isArray(names) || !names.length || names.length > 16) return "secrets must list the secrets the command needs by name (1 to 16 of them).";
    for (const n of names) {
        const bad = secretNameError(n);
        if (bad) return bad;
        if (!store.has(n)) return `This session doesn't hold ${n}. Ask the user for it with request_secret first.`;
    }
    if (args.description !== undefined && typeof args.description !== "string") return "description must be a string.";
    if (args.timeout !== undefined && (typeof args.timeout !== "number" || !Number.isFinite(args.timeout) || args.timeout <= 0)) return "timeout must be a positive number of milliseconds.";
    return undefined;
}

export function secretTools(h: SecretToolHost): ServerTool[] {
    return [
        {
            name: "request_secret",
            title: "Ask the user for a secret",
            description: `Asks the user to type in a secret (an API token, a password) a command needs, without its value reaching you. name is the environment variable it becomes (e.g. GITHUB_TOKEN). ${SECRET_NAME_RULE} purpose is one or two sentences on what it's for, shown to the user. You get back whether it was provided, never the value; use it with run_with_secrets. If the user declines, don't ask again unless they bring it up. Asking again for the same name replaces the value. Don't write secrets into files: the CLI's own Read or Grep can send those files straight to its model, which Cavvy can't redact. Use secrets only in the command.`,
            inputSchema: {
                type: "object",
                properties: {
                    name: { type: "string", description: `The environment variable it becomes: capital letters, digits and underscores (e.g. GITHUB_TOKEN). ${SECRET_NAME_RULE}` },
                    purpose: { type: "string", description: "One or two sentences on what it's for" },
                },
                required: ["name", "purpose"],
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
            async call(args, ctx) {
                const bad = secretNameError(args.name);
                if (bad) return fail(bad);
                const p = cleanPurpose(args.purpose);
                if ("error" in p) return fail(p.error);
                const denied = await h.authorize?.("request_secret", args, ctx.signal);
                if (denied) return denied;
                const r = await requestSecret({ store: h.store, ask: h.ask, name: args.name as string, purpose: redact(p.text), signal: ctx.signal, using: "run_with_secrets" });
                return { text: r.text, isError: r.isError };
            },
        },
        {
            name: "run_with_secrets",
            title: "Run a command with secrets",
            description: `Runs one shell command in the session's folder with Cavvy's shell, with the named secrets (from request_secret) in its environment, and returns its output with their values redacted. Write $NAME in the command, never a value. ${SECRET_NAME_RULE} It's checked like any shell command: deny rules and plan mode refuse it, and the permission mode decides the rest; when the user is asked, they see the command as written. Redaction can't catch a value that's been deliberately transformed (split, reversed, re-encoded), so don't. Don't write secrets into files: the CLI's own Read or Grep can send those files straight to its model, which Cavvy can't redact. Use secrets only in the command. timeout is in milliseconds (default 120000, max ${MAX_TIMEOUT_MS}).`,
            inputSchema: {
                type: "object",
                properties: {
                    command: { type: "string", description: "The command to run, using $NAME for each secret" },
                    secrets: { type: "array", items: { type: "string" }, description: "The secrets it needs, by name" },
                    description: { type: "string", description: "Clear 5-10 word description of what the command does" },
                    timeout: { type: "number", description: "Timeout in milliseconds" },
                },
                required: ["command", "secrets"],
            },
            annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
            async call(args, ctx) {
                const bad = secretCallError(args, h.store);
                if (bad) return fail(bad);
                const timeoutMs = args.timeout === undefined ? undefined : Math.min(MAX_TIMEOUT_MS, args.timeout as number);
                const denied = await h.authorize?.("run_with_secrets", args, ctx.signal);
                if (denied) return denied;
                const r = await h.run({ command: args.command as string, names: [...new Set(args.secrets as string[])], description: args.description as string | undefined, timeoutMs, cli: ctx.cli }, ctx.signal);
                return { text: redact(r.text), isError: r.isError };
            },
        },
    ];
}

/** The transcript's label for one of these tools (by its MCP name), or undefined. */
export function secretToolTitle(name: string, input: Record<string, unknown>): string | undefined {
    const tool = name.replace(`mcp__${MCP_SERVER_NAME}__`, "");
    const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    if (tool === "request_secret") return `RequestSecret(${s(input.name).slice(0, 64)})`;
    if (tool === "run_with_secrets") return `RunWithSecrets(${s(input.description) || s(input.command).split("\n")[0]!.slice(0, 80)})`;
    return undefined;
}
