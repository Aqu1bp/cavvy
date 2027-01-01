export class RequestError extends Error {
    constructor(
        message: string,
        readonly code?: string,
        /** With "needs_trust": the folder whose trust would let it go ahead. */
        readonly folder?: string,
    ) {
        super(message);
    }
}

/** Only the local server raises these. A remote reply must never acquire this
 * marker: server.ts uses it to decide whose code and trust folder to pass on. */
export class RpcError extends RequestError {}

export type RpcFailure = Pick<RequestError, "message" | "code" | "folder">;

/** Keep invalid fields for callers which have to refuse them, such as a bad trust path. */
export function failureFields(error: unknown): Partial<Record<keyof RpcFailure, unknown>> {
    return error && typeof error === "object" ? error : {};
}

/** A reply with an error is still a failure if the other end sent no details. */
export function replyError(error: unknown, fallback: string, unknownMethod?: string): RequestError {
    const e = failureFields(error);
    const code = typeof e.code === "string" ? e.code : undefined;
    const message = code === "unknown_method" && unknownMethod ? unknownMethod
        : typeof e.message === "string" && e.message ? e.message : fallback;
    return new RequestError(message, code, typeof e.folder === "string" ? e.folder : undefined);
}
