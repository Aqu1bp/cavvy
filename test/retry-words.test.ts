import { describe, expect, test } from "bun:test";
import { retryWords } from "../src/agent/retry-words";
import { claudeRetryReason } from "../src/backends/claude-protocol";
import { codexAttempt, codexRetryReason, codexWarning } from "../src/backends/codex-items";

const LOST = "Connection problem";

describe("why it's retrying, in words", () => {
    // Each as its CLI, or the client Cavvy asks with, said it when the connection was cut or there was none.
    test.each([
        "stream reading error: unexpected EOF",
        `request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": unexpected EOF`,
        `request failed: Post "https://example.com": dial tcp: lookup example.com: no such host`,
        "reqwest error stream: Transport error: error decoding response body",
        "request error: error sending request for url (https://cli-chat-proxy.grok.com/v1/responses): client error (Connect): tunnel error: unexpected end of file",
        "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch() (ECONNRESET)",
        "Unable to connect. Is the computer able to access the url?",
        "getaddrinfo ENOTFOUND api.example.com",
        "connect ETIMEDOUT 10.0.0.1:443",
        "socket hang up",
        "IO error: Connection refused (os error 111)",
        "Connection error to Gateway: fetch failed",
        "OpenAI: stream ended before the response completed",
    ])("a lost connection: %s", (reason) => expect(retryWords(reason)).toBe(LOST));

    test.each([
        "503 overloaded",
        "529 Overloaded",
        "502 Bad Gateway: upstream connection refused",
        "Gateway API error 502 Bad Gateway: upstream connection refused",
        "unexpected status 504: connection timed out",
        "Google Gemini: Resource has been exhausted (429)",
        "Rate limit reached for gpt-6 in organization. Please try again in 2s.",
        "The model is at capacity",
        "OpenAI: Upstream stream ended before generation completed (server_error)",
    ])("anything else, as it's said: %s", (reason) => expect(retryWords(reason)).toBe(reason));

    test("Claude Code says no status and \"unknown\" when no answer came", () => {
        expect(retryWords(claudeRetryReason({ subtype: "api_retry", attempt: 3, error_status: null, error: "unknown" }))).toBe(LOST);
        expect(retryWords(claudeRetryReason({ subtype: "api_retry", attempt: 3 }))).toBe(LOST);
        expect(retryWords(claudeRetryReason({ subtype: "api_retry", attempt: 1, error_status: 503, error: "overloaded" }))).toBe("503 overloaded");
        expect(retryWords(claudeRetryReason({ subtype: "api_retry", attempt: 1, error_status: null, error: "rate_limit" }))).toBe("rate_limit");
    });

    test("Codex says \"Reconnecting... 2/5\" for a lost connection and a busy server: its details tell them apart", () => {
        const lost = { message: "Reconnecting... 2/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: "stream disconnected before completion: URL error: Proxy connection failed: HTTP CONNECT response missing status line" };
        const waits = { message: "Reconnecting... waiting for network", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: "Connection failed: error sending request" };
        const busy = { message: "Reconnecting... 3/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } }, additionalDetails: "unexpected status 503 Service Unavailable: Service busy, url: http://127.0.0.1:54847/v1/responses" };
        const limit = { message: "Reconnecting... 1/5", additionalDetails: "stream disconnected before completion: Rate limit reached for gpt-6. Please try again in 2s." };
        expect([lost, waits, busy, limit].map((e) => retryWords(codexRetryReason(e)))).toEqual([LOST, LOST, "503 Service Unavailable: Service busy", "Rate limit reached for gpt-6. Please try again in 2s."]);
        expect([lost, waits, busy].map(codexAttempt)).toEqual([2, undefined, 3]);
        // An older one, with no details.
        expect(codexRetryReason({ message: "Reconnecting... 1/5" })).toBe("Reconnecting...");
        expect(codexRetryReason(undefined)).toBe("Codex is retrying");
        // What it says beside it of how it asks again is left out; its other warnings aren't.
        expect(codexWarning({ message: "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: URL error: Proxy connection failed" })).toBe("");
        expect(codexWarning({ summary: "Model metadata for `gpt-test` not found." })).toBe("Model metadata for `gpt-test` not found.");
    });
});
