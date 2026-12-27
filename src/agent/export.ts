// Shared by /export and session.export. Each client chooses the heading and where to put the Markdown.
import { askedHeading, askedText } from "./asked";
import { promptText, steeredTexts } from "./history-digest";
import type { Session } from "./session";
import { attachmentsNote } from "../providers/files";
import { continuationGroups, textOf } from "../providers/types";
import { redact, redactPrefix } from "../util/redact";

// The complete document is redacted below. Only shortened values need a separate pass,
// while a secret that straddles the cutoff can still be recognized in full.
function preview(text: string, limit: number): string {
    return text.length > limit ? redactPrefix(text, limit) : text;
}

export function sessionMarkdown(session: Pick<Session, "messages" | "model">, cwd: string, title: string): string {
    const out = [`# ${title}`, "", `- Directory: ${cwd}`, `- Model: ${session.model ?? "?"}`, `- Exported: ${new Date().toISOString()}`, ""];
    for (const group of continuationGroups(session.messages)) {
        const msg = group[0]!;
        if (msg.role === "assistant") {
            const reply = group.map(textOf).join("").trim();
            if (reply) out.push("## Assistant", "", reply, "");
            for (const part of group) for (const p of part.content) {
                if (p.type === "tool_call") out.push(`**${p.name}** \`${preview(JSON.stringify(p.input) ?? "", 300)}\``, "");
            }
            continue;
        }
        const kind = msg.meta?.kind;
        if (kind === "tool_results") {
            for (const p of msg.content) {
                if (p.type !== "tool_result") continue;
                const result = typeof p.content === "string" ? preview(p.content, 4000) : "";
                out.push(`<details><summary>Result: ${p.toolName}${p.isError ? " (error)" : ""}</summary>`, "", "```", result, "```", "</details>", "");
            }
            // A message sent during the call shares the result's envelope, including its attachments.
            const steered = steeredTexts(msg);
            if (steered.length) {
                const note = attachmentsNote(msg.content);
                out.push("## User", "", ...steered, ...(note ? ["", `*${note}*`] : []), "");
            }
            continue;
        }
        const asked = askedText(msg);
        const text = asked ?? promptText(msg);
        const note = attachmentsNote(msg.content);
        if (!text && !note) continue;
        const heading = asked !== undefined ? askedHeading(msg) : kind === "summary" ? "Summary of earlier conversation" : "User";
        out.push(`## ${heading}`, "", ...(text ? [text] : []), ...(note ? [`*${note}*`] : []), "");
    }
    return redact(out.join("\n"));
}
