// What went wrong with a model request, and waiting that ends when the user stops.

import { ProviderError } from "../providers/types";

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new ProviderError("aborted"));
        const t = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(t);
            reject(new ProviderError("aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/** The promise's value, or `fallback` once the signal ends. */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal, fallback: T): Promise<T> {
    if (signal.aborted) return Promise.resolve(fallback);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<T>((r) => {
        onAbort = () => r(fallback);
        signal.addEventListener("abort", onAbort, { once: true });
    });
    return Promise.race([p, aborted]).finally(() => signal.removeEventListener("abort", onAbort!));
}

export function isAbort(e: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    const err = e as { name?: string; message?: string };
    return err?.name === "AbortError" || err?.message === "aborted";
}

export function isContextOverflow(e: unknown): boolean {
    const err = e as ProviderError;
    const msg = String(err?.message ?? "") + String(err?.body ?? "");
    return (err?.status === 400 || err?.status === 413 || err?.status === undefined) && /prompt is too long|context.{0,20}(length|window|limit)|maximum context|too many (input )?tokens|input (is )?too long|exceeds the context|exceeds the maximum number of tokens/i.test(msg);
}

/**
 * A request refused for its images: too large, too many, not decodable, or a
 * model that takes none. Anthropic's "many-image requests" is documented,
 * and its "image dimensions exceed max allowed size" seen live; OpenRouter's
 * "No endpoints found that support image input" and the other wordings are
 * the shapes such errors take. "image" counts as a word only, not inside a
 * name (a tool called image_lookup), and an error about a tool's or
 * function's schema is never about the conversation's images.
 */
export function isImageRejection(e: unknown): boolean {
    const err = e as ProviderError;
    const msg = String(err?.message ?? "") + String(err?.body ?? "");
    if (!(err?.status === 400 || err?.status === 404 || err?.status === 413 || err?.status === 422) || isContextOverflow(e)) return false;
    if (/\b(tool|function)s?\b[^\n]{0,40}\b(schema|parameters)\b|\b(schema|parameters)\b[^\n]{0,40}\b(tool|function)s?\b|input_schema|\btools\.\d/i.test(msg)) return false;
    return /many-image|(?<![\w-])images?(?![\w-])[^.\n]{0,80}\b(exceeds?|too (large|big|many)|dimensions?|invalid|could not|couldn't|unable to|not supported|unsupported|does not match|not (a )?valid)|\b(invalid|unsupported|could not process|cannot process|can't process)\b[^.\n]{0,30}(?<![\w-])images?(?![\w-])|image_url|image input|image_parse_error/i.test(msg);
}

/** A StopFailure hook's matcher value: what kind of error ended the turn. */
export function errorType(message: string): string {
    const m = message.toLowerCase();
    if (/rate.?limit|\b429\b|usage limit|too many requests/.test(m)) return "rate_limit";
    if (/overloaded|\b529\b/.test(m)) return "overloaded";
    if (/\b401\b|\b403\b|unauthori[sz]ed|authentication|invalid (api )?key|not (signed|logged) in/.test(m)) return "authentication_failed";
    if (/billing|credit|\b402\b|payment|quota/.test(m)) return "billing_error";
    if (/\b5\d\d\b|server error|internal error|bad gateway|unavailable/.test(m)) return "server_error";
    if (/output token limit|max.?tokens/.test(m)) return "max_output_tokens";
    return "unknown";
}
