// Shared by the editor and the server. Project, trust and collision checks stay on the server.
import { SCRIPT_ICONS, SCRIPT_LIMITS, type ScriptIcon } from "./protocol";
import { RpcError } from "./rpc-error";

/** C0 and C1 controls (tabs and newlines among them), line separators, and the invisible characters that reorder text. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const LINE_BREAK = /[\r\n\u2028\u2029]/;

export interface ScriptInput {
    name: string;
    command: string;
    icon?: ScriptIcon;
}

/** A script's fields, trimmed and checked; throws an RpcError (code "invalid") that says what's wrong. */
export function validateScript(input: { name?: unknown; command?: unknown; icon?: unknown }): ScriptInput {
    if (typeof input.name !== "string") throw new RpcError("The script's name must be text", "invalid");
    const name = input.name.trim();
    if (!name) throw new RpcError("Give the script a name", "invalid");
    if (name.length > SCRIPT_LIMITS.name) throw new RpcError(`Script names can be at most ${SCRIPT_LIMITS.name} characters`, "invalid");
    if (CONTROL.test(name)) throw new RpcError("Script names can't contain control characters", "invalid");

    if (typeof input.command !== "string") throw new RpcError("The script's command must be text", "invalid");
    const command = input.command.trim();
    if (!command) throw new RpcError("Enter the command the script runs", "invalid");
    if (LINE_BREAK.test(command)) throw new RpcError("A script's command must be a single line (join several commands with && or ;)", "invalid");
    if (CONTROL.test(command)) throw new RpcError("A script's command can't contain tabs, escapes or other control characters", "invalid");
    if (command.length > SCRIPT_LIMITS.command) throw new RpcError(`A script's command can be at most ${SCRIPT_LIMITS.command} characters`, "invalid");

    let icon: ScriptIcon | undefined;
    if (input.icon !== undefined && input.icon !== null && input.icon !== "") {
        if (typeof input.icon !== "string" || !(SCRIPT_ICONS as readonly string[]).includes(input.icon)) throw new RpcError(`Unknown script icon (use one of: ${SCRIPT_ICONS.join(", ")})`, "invalid");
        icon = input.icon as ScriptIcon;
    }
    return icon ? { name, command, icon } : { name, command };
}
