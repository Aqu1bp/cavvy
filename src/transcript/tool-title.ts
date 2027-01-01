/** A command that only waits (`sleep 240`, `sleep 4m; echo done`): how long, in seconds. */
export function sleepSeconds(command: unknown): number | undefined {
    if (typeof command !== "string") return undefined;
    const m = /^\s*sleep\s+(\d+(?:\.\d+)?)([smh]?)\s*(?:(?:;|&&)\s*echo(?:\s+[\w .,:!-]*)?)?\s*;?\s*$/.exec(command);
    if (!m) return undefined;
    const s = Number(m[1]) * (m[2] === "h" ? 3600 : m[2] === "m" ? 60 : 1);
    return s > 0 ? s : undefined;
}

/** "Read(src/a.ts)" -> { verb: "Read", arg: "src/a.ts" } */
export function splitTitle(title: string): { verb: string; arg?: string } {
    const m = title.match(/^([\w .-]+?)\((.*)\)$/s);
    if (m) return { verb: m[1]!, arg: m[2] };
    return { verb: title };
}
