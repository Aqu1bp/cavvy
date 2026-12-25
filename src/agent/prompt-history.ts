// Prompt history (up-arrow), shared across sessions per project.

import { chmodSync, appendFileSync, existsSync } from "fs";
import { redactedJson } from "../util/redact";
import { linesFromEnd } from "../util/lines";
import { paths, ensureDir } from "../config/paths";

export function loadPromptHistory(cwd: string, limit = 500): string[] {
    const file = paths.history();
    if (!existsSync(file)) return [];
    try {
        const out: string[] = [];
        // From its end, as far back as it takes: it's every project's, kept for good.
        linesFromEnd(file, (raw) => {
            if (!raw) return;
            try {
                const e = JSON.parse(raw) as { cwd: string; text: string };
                if (e.cwd === cwd && e.text && out[out.length - 1] !== e.text) out.push(e.text);
            } catch {
                // ignore
            }
            return out.length < limit;
        });
        return out.reverse();
    } catch {
        return [];
    }
}

export function appendPromptHistory(cwd: string, text: string) {
    try {
        ensureDir(paths.home());
        const file = paths.history();
        const existed = existsSync(file);
        appendFileSync(file, redactedJson({ cwd, text, ts: Date.now() }) + "\n", { mode: 0o600 });
        if (!existed) chmodSync(file, 0o600);
    } catch {
        // ignore
    }
}
