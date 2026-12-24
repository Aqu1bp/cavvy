// lib/tags.tsx, loaded with the first @ in a message: not with the window.
import { createSignal } from "solid-js";

const [tags, setTags] = createSignal<typeof import("./tags")>();
let asked = false;
export function tagsFor(text: string) {
    if (!text.includes("@")) return undefined;
    if (!asked) (asked = true), void import("./tags").then((m) => setTags(() => m), () => (asked = false));
    return tags();
}
