/** The approval card only pulls out a heading at the start. Keep later headings with their paragraphs. */
export function planParts(plan: string) {
    const m = /^\s*#{1,3}\s+(.+)\n+/.exec(plan);
    return m ? { title: m[1]!.trim(), body: plan.slice(m[0].length) } : { title: undefined, body: plan };
}

function titleIndex(lines: string[]): number {
    const heading = lines.findIndex((line) => /^#{1,6}\s+\S/.test(line.trim()));
    return heading >= 0 ? heading : lines.findIndex((line) => line.trim().length > 0);
}

/** The plan's first heading (or first line), without "Plan:" and Markdown marks. */
export function planTitle(plan: string): string {
    const lines = plan.split("\n");
    const line = lines[titleIndex(lines)]?.trim() ?? "";
    return line
        .replace(/^#+\s*/, "")
        .replace(/^(implementation\s+)?plan\s*[:\-–—]\s*/i, "")
        .replace(/[*_`[\]]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
}

/** The plan under its title: what the card's preview shows (the title's own line isn't repeated). */
export function planBody(plan: string): string {
    const lines = plan.split("\n");
    const at = titleIndex(lines);
    if (at >= 0) lines.splice(at, 1);
    return lines.join("\n").trim();
}
