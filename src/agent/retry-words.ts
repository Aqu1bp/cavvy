// What a retry says to the person: a lost connection in the same plain words whoever lost it, anything else in its own.

/** What fetch, the CLIs' HTTP clients (reqwest, Go's, undici) and the system call a connection that failed or went away. */
const CONNECTION = new RegExp(
    [
        "\\bE(CONNRESET|CONNREFUSED|CONNABORTED|NOTFOUND|TIMEDOUT|HOSTUNREACH|NETUNREACH|NETDOWN|AI_AGAIN|PIPE)\\b",
        "\\bconnection (error|failed|problem|refused|closed|lost|reset|aborted|timed out|was closed)\\b",
        "\\b(connect|tunnel|transport|URL) error\\b",
        "\\bsocket (hang up|connection was closed)",
        "\\bunexpected (EOF|end of file)\\b",
        "\\b(error sending request|error decoding response body|fetch failed|failed to fetch|unable to connect|cannot connect|no such host|broken pipe|TLS handshake|i/o timeout)\\b",
        "\\bnetwork (is|was) (unreachable|down|changed)\\b",
        "\\b(stream|websocket) closed\\b|\\bstream ended before the response completed\\b",
    ].join("|"),
    "i",
);

/** The server did answer: its status says more. */
const ANSWERED = /^\d{3}\b|\b(status|status code|API error) [1-5]\d\d\b|\([1-5]\d\d\)/i;

export const isConnectionProblem = (reason: string): boolean => !ANSWERED.test(reason) && CONNECTION.test(reason);

/** Why it's asking again. The raw reason stays in the event, for scripts (headless, SDK). */
export const retryWords = (reason: string): string => (isConnectionProblem(reason) ? "Connection problem" : reason);
