// Shared by the composer and the machine that receives a message.
import { fileText, isPdf } from "./file-content";

/**
 * What a message can carry besides images. Files over the inline cap
 * stay in the project. The total keeps their base64 data (about 27 MB)
 * below the 48 MB WebSocket limit.
 */
export const ATTACH_LIMITS = {
    textBytes: 512 * 1024,
    pdfBytes: 10 * 1024 * 1024,
    files: 10,
    totalBytes: 20 * 1024 * 1024,
    nameChars: 120,
};

export type AttachedFrom = "side-chat";
export interface TextSource {
    /** Typed or pasted by the user. */
    pasted?: boolean;
    /** An answer brought back from a side chat. */
    from?: AttachedFrom;
    /** Text from a terminal or a previously saved text file. */
    textOnly?: boolean;
}

/** Discard unknown flags, and never put two origins on the same text. */
export function textSource(s: TextSource): TextSource {
    if (s.pasted === true) return { pasted: true };
    if (s.from === "side-chat") return { from: s.from };
    return s.textOnly === true ? { textOnly: true } : {};
}

export function wireFile(f: { name: string } & TextSource, data: string) {
    return { name: f.name, data, ...textSource(f) };
}

/** The composer needn't decode large text. The server still reads it to
 * redact it before saving, and checks the size again after redaction. */
export function attachmentContent(bytes: Uint8Array, source: TextSource, readLargeText: boolean) {
    const knownText = source.pasted || source.from || source.textOnly;
    if (isPdf(bytes, !!knownText)) return { kind: "pdf" as const, inline: bytes.length <= ATTACH_LIMITS.pdfBytes };
    const inline = bytes.length <= ATTACH_LIMITS.textBytes;
    const text = inline || readLargeText ? fileText(bytes) : undefined;
    return text === undefined ? { kind: "file" as const } : { kind: "text" as const, inline, text };
}
