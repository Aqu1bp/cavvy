// Tagging a suggested task in a message: @"its title". Shared with the GUI, which writes them: nothing here reads a file.

/** A title as its tag has it: no double quotes, which end it, on one line. */
const inTag = (title: string) => title.replace(/["“”]/g, "'").replace(/\s+/g, " ").trim();

export const tagText = (title: string) => `@"${inTag(title)}"`;

/** The same however its quotes, case and spaces were written. */
export const tagKey = (title: string) => inTag(title).toLowerCase().replace(/['‘’]/g, "");

/** What's tagged by a quoted name in `text`, each once: suggested tasks, and paths with spaces, which look the same. */
export function quotedTags(text: string): string[] {
    const names = [...text.matchAll(/(?:^|\s)@"([^"\n]{1,200})"/g)].map((m) => m[1]!);
    return [...new Set(names)];
}
