import { plain } from "../../../src/transcript/escapes";

// A textarea reads only text and character references. Headless component tests have no page.
let area: HTMLTextAreaElement | undefined;
export function decodeHTML(s: string): string {
    if (typeof document === "undefined" || !document.createElement) return plain(s);
    area ??= document.createElement("textarea");
    area.innerHTML = s;
    return area.value;
}
