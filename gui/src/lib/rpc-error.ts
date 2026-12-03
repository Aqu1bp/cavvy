// A server's refusal, as the app's calls throw it: its own file, free of the app's connection and platform code, so
// pure helpers (lib/suggestions.ts) and the iPhone app can tell it apart with instanceof.

export class RpcError extends Error {
    constructor(
        message: string,
        readonly code?: string,
        /** With "needs_trust": the folder to trust. */
        readonly folder?: string,
    ) {
        super(message);
    }
}
