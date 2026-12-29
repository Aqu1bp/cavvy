// How a file is recognized at both ends of the connection. A paste is
// always text, even if someone pasted the beginning of a PDF.

export function looksBinary(buf: Uint8Array): boolean {
    const n = Math.min(buf.length, 8000);
    let suspicious = 0;
    for (let i = 0; i < n; i++) {
        const c = buf[i]!;
        if (c === 0) return true;
        if (c < 7 || (c > 13 && c < 32)) suspicious++;
    }
    return n > 0 && suspicious / n > 0.1;
}

export function lineCount(text: string): number {
    if (!text) return 0;
    return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export const isPdf = (b: Uint8Array, knownText: boolean) => !knownText && b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d; // %PDF-

/** Undefined for invalid UTF-8 or binary data. An empty string is a valid file. */
export function fileText(bytes: Uint8Array): string | undefined {
    if (looksBinary(bytes)) return;
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        return;
    }
}
