// Tags as written in a prompt, shared by the desktop and phone renderers.
export interface Tag {
    start: number;
    end: number;
    /** What it names: no @, no quotes. */
    name: string;
    /** Written with quotes, as a task's is, and a path with spaces. */
    quoted: boolean;
}

export function tagsIn(text: string): Tag[] {
    return [...text.matchAll(/(^|\s)@(?:"([^"\n]{1,200})"|([^\s"]+))/g)].flatMap((m) => {
        const start = m.index! + m[1]!.length;
        const name = m[2] ?? m[3]!.replace(/[.,;:!?)]+$/, "");
        return name ? [{ start, end: start + 1 + name.length + (m[2] === undefined ? 0 : 2), name, quoted: m[2] !== undefined }] : [];
    });
}

/** The tags of a message sent or waiting: a quoted one (nothing else is written so), and a file its turn says was attached ("Attached a.ts"). */
export function sentTags(text: string, said: readonly string[]): Tag[] {
    const attached = said.flatMap((s) => (s.startsWith("Attached ") ? [s.slice(9)] : [])).join(", ").replace(/“[^”]*”/g, "");
    const has = (name: string) => `, ${attached}, `.replaceAll("/, ", ", ").includes(`, ${name.replace(/^\.\//, "").replace(/\/$/, "")}, `);
    return tagsIn(text).filter((t) => t.quoted || has(t.name));
}
