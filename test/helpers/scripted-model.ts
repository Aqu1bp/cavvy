// A Chat Completions server that answers as a test's own script says: what it's sent in, text and tool calls out.

export interface Asked {
    system: string;
    /** The conversation as sent, without the system prompt. */
    messages: { role: string; content?: unknown; tool_calls?: { function: { name: string; arguments: string } }[] }[];
    tools: string[];
    /** Everything in the conversation as one text. */
    text: string;
    /** The last message. */
    last: string;
}
export interface Say {
    text?: string;
    tools?: { name: string; input: Record<string, unknown> }[];
    /** Answered with this HTTP status instead. */
    fail?: { status: number; message: string };
}

const flat = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n") : "");

export function startScriptedModel(script: (a: Asked) => Say | Promise<Say>) {
    let calls = 0;
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 120,
        async fetch(req) {
            const url = new URL(req.url);
            if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "scripted", context_length: 200_000 }, { id: "small", context_length: 200_000 }] });
            const body = (await req.json()) as { messages: Asked["messages"]; tools?: { function: { name: string } }[]; model: string };
            const system = flat(body.messages.find((m) => m.role === "system")?.content);
            const messages = body.messages.filter((m) => m.role !== "system");
            const say: Say = body.model === "small" ? { text: "A title" } : await script({ system, messages, tools: (body.tools ?? []).map((t) => t.function.name), text: messages.map((m) => flat(m.content)).join("\n"), last: flat(messages.at(-1)?.content) });
            if (say.fail) return Response.json({ error: { message: say.fail.message } }, { status: say.fail.status });
            const chunks: unknown[] = [];
            if (say.text) chunks.push({ choices: [{ index: 0, delta: { role: "assistant", content: say.text } }] });
            (say.tools ?? []).forEach((t, index) => chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index, id: `call_${++calls}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.input) } }] } }] }));
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: say.tools?.length ? "tool_calls" : "stop" }] }, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } });
            return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
        },
    });
    return { url: `http://127.0.0.1:${server.port}/v1`, stop: () => void server.stop(true) };
}
