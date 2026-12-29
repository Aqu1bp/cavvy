// Shared by the editor and the machine applying a title change.
export const TITLE_LIMIT = 256;
export const titleProblem = (title: string) => title.length > TITLE_LIMIT ? `Use at most ${TITLE_LIMIT} characters for the title.` : undefined;

/** Send only changes made since the editor opened. A refresh may have
 * brought in someone else's edits to the other field. */
export function itemChanges(original: { title: string; base?: string }, title: string, base?: string) {
    const t = title.trim(), b = base?.trim();
    if (!t) return;
    const changeTitle = t !== original.title;
    const changeBase = original.base !== undefined && b && b !== original.base;
    if (changeTitle || changeBase) return { do: "edit" as const, ...(changeTitle ? { title: t } : {}), ...(changeBase ? { base: b } : {}) };
}
