import { ENTITY } from "./escapes";

// Markdown reads numeric references as Unicode, without HTML's special mapping for 128–159.
function numeric(ref: string): string {
    const hex = ref[2] === "X" || ref[2] === "x";
    const n = parseInt(ref.slice(hex ? 3 : 2), hex ? 16 : 10);
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "�";
}

function characterOf(ref: string): string {
    if (ref[1] === "#") return numeric(ref);
    return ENTITY[ref] ?? (require("entities/decode") as typeof import("entities/decode")).decodeHTML(ref);
}

// The same complete references Markdown leaves for the browser. Decode each only once.
// Keep the named character table off the startup path for the terminal and phone.
export function readReferences(text: string, show?: (character: string, source: string) => string): string {
    if (!text.includes("&")) return text;
    return text.replace(/&(?:#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);/g, (ref) => {
        const character = characterOf(ref);
        return show ? show(character, ref) : character;
    });
}
