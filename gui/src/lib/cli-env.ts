import { createMemo, createSignal } from "solid-js";
import type { AgentEnvVar } from "@shared/protocol";
import { envNameProblem, looksSecret } from "@shared/env-names";

/**
 * A variable being edited. `saved`: a secret with a value already saved, kept when its value is left blank. `auto`: a
 * new row whose lock follows its name (a credential's name locks it) until the lock is used by hand.
 */
interface EnvRow {
    key: number;
    name: string;
    value: string;
    secret: boolean;
    saved?: string;
    auto: boolean;
}

let next = 0;
const blankRow = (): EnvRow => ({ key: next++, name: "", value: "", secret: false, auto: true });
const envRows = (vars: readonly AgentEnvVar[] | undefined): EnvRow[] =>
    vars?.length ? vars.map((v) => ({ key: next++, name: v.name, value: v.value ?? "", secret: Boolean(v.secret), saved: v.secret ? v.name : undefined, auto: false })) : [blankRow()];

export const valueHint = (r: EnvRow) => r.secret && r.saved === r.name.trim() ? "Saved" : "value";

/** What's saved: blank rows dropped; a saved secret left blank keeps its value (sent without one). */
const envVars = (rows: readonly EnvRow[]): AgentEnvVar[] =>
    rows
        .filter((r) => r.name.trim() || r.value)
        .map((r) => ({ name: r.name.trim(), ...(r.secret ? { secret: true } : {}), ...(r.secret && !r.value && r.saved === r.name.trim() ? {} : { value: r.value }) }));

/** What's wrong with each row's name, as the server would refuse it on Save (a reserved name, a bad one, one twice), by row. */
function envProblems(rows: readonly EnvRow[]): Map<number, string> {
    const out = new Map<number, string>();
    const seen = new Set<string>();
    for (const r of rows) {
        const name = r.name.trim();
        if (!name) {
            if (r.value || r.saved) out.set(r.key, "Enter a variable name.");
            continue;
        }
        const problem = envNameProblem(name) ?? (seen.has(name) ? `${name} is there twice.` : undefined);
        if (problem) out.set(r.key, problem);
        // A saved secret only exists under its original name. Dropping
        // that name or making the field plain would delete the saved value.
        else if (r.saved && !r.value && (!r.secret || r.saved !== name)) out.set(r.key, "Enter a new value or restore the saved variable.");
        seen.add(name);
    }
    return out;
}

/** Shared edits and validation. Only a new variable follows its name until the user chooses the lock. */
export function createEnvEditor(initial?: readonly AgentEnvVar[]) {
    const [rows, setRows] = createSignal(envRows(initial));
    const problems = createMemo(() => envProblems(rows()));
    const update = (key: number, change: (r: EnvRow) => Partial<EnvRow>) =>
        setRows((list) => list.map((r) => r.key === key ? { ...r, ...change(r) } : r));
    return {
        rows, problems,
        blocked: () => problems().size > 0,
        vars: () => envVars(rows()),
        reset: (vars?: readonly AgentEnvVar[]) => { setRows(envRows(vars)); },
        add: () => { setRows((list) => [...list, blankRow()]); },
        remove: (key: number) => { setRows((list) => list.filter((r) => r.key !== key)); },
        rename: (key: number, name: string) => { update(key, (r) => ({ name, secret: r.auto ? looksSecret(name) : r.secret })); },
        value: (key: number, value: string) => { update(key, () => ({ value })); },
        secret: (key: number, secret: boolean) => { update(key, () => ({ secret, auto: false })); },
    };
}
export type EnvEditorState = ReturnType<typeof createEnvEditor>;

/** The lines of a box, trimmed, without blank ones. */
const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

export function instanceFields(f: { name: string; path: string; args: string; models: string }, env: EnvEditorState) {
    return { name: f.name.trim(), path: f.path.trim() || undefined, args: lines(f.args), env: env.vars(), models: lines(f.models) };
}
