// Review comments sent from the GUI's diff pane quote the lines they're on.

export const REVIEW_BLOCK = /<review_comment file="([^"]*)" lines="[^"]*">\n([\s\S]*?)\n<\/review_comment>/g;

/** The last matching fence encloses the quoted lines. An earlier diff can be the author's own example. */
export function reviewQuote(body: string) {
    const closing = body.lastIndexOf("\n");
    const fence = body.slice(closing + 1);
    if (!/^`{3,}$/.test(fence)) return undefined;
    const marker = `\n\n${fence}diff\n`;
    const at = body.lastIndexOf(marker, closing);
    if (at < 0) return undefined;
    return { at, snippet: body.slice(at + marker.length, closing) };
}

/**
 * File and skill mentions come from the author's words, including any diff they wrote.
 * Skip the header and quoted repository lines. The composer needs positions in the original text.
 */
export function withoutReviewQuotes(text: string, keepOffsets = false): string {
    if (!text.includes("<review_comment ")) return text;
    return text.replace(REVIEW_BLOCK, (block, _path, body: string) => {
        const quote = reviewQuote(body);
        if (!quote) return block;
        const words = body.slice(0, quote.at);
        if (!keepOffsets) return `\n${words}\n`;
        const start = block.indexOf(">\n") + 2;
        return " ".repeat(start) + words + " ".repeat(block.length - start - words.length);
    });
}
