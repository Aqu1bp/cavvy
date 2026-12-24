// The message box's menu (Composer.tsx): / commands, @ files, tasks and resources, $ skills. Loaded when one first opens.
import { For, Match, Show, Switch } from "solid-js";
import { Database, FileText, Folder, Lightbulb, Slash, Sparkles } from "lucide-solid";
import type { CommandInfo, McpResourceInfo, SuggestionMatch } from "@shared/protocol";

/** A mention's own name: `email.ts` of `src/auth/email.ts`, `auth/` of `src/auth/`. */
const fileName = (path: string) => path.replace(/\/$/, "").split("/").pop()! + (path.endsWith("/") ? "/" : "");
/** The folder it's in, said after its name: `src/auth` of `src/auth/email.ts`; "" at the top. */
const fileDir = (path: string) => path.replace(/\/$/, "").split("/").slice(0, -1).join("/");

/** `mention`: a skill picked from the $ menu, which goes in where the $ is. */
export type MenuItem = { kind: "command"; cmd: CommandInfo; mention?: boolean } | { kind: "file"; path: string } | { kind: "resource"; res: McpResourceInfo } | { kind: "task"; task: SuggestionMatch };
export type MenuStatus = "loading" | "empty" | "error" | "no-skills";

export default function ComposerMenu(p: { id: string; items: MenuItem[]; sel: number; onSel: (i: number) => void; status?: MenuStatus; searchedResources: boolean; attachments: number; ref: (el: HTMLDivElement) => void; onPick: (item: MenuItem) => void }) {
    return (
        <div class={`suggest menu ${p.items.some((m) => m.kind !== "command") ? "files" : ""}`} ref={p.ref} id={p.id} role="listbox" aria-label="Composer suggestions" aria-busy={p.status === "loading"}>
            <For each={p.items}>
                {(item, i) => (
                    <button
                        id={`${p.id}-${i()}`}
                        role="option"
                        aria-selected={i() === p.sel}
                        tabIndex={-1}
                        class={`suggest-item ${i() === p.sel ? "sel" : ""}`}
                        data-active={i() === p.sel || undefined}
                        onMouseDown={(e) => {
                            e.preventDefault();
                            // A click fills it in; it's sent from the box.
                            p.onPick(item);
                        }}
                        onMouseMove={() => p.onSel(i())}
                    >
                        <Switch>
                            <Match when={item.kind === "command" && item}>
                                {(c) => (
                                    <>
                                        <Show when={c().cmd.skill} fallback={<Slash size={13} class="suggest-icon" />}>
                                            <Sparkles size={13} class="suggest-icon" />
                                        </Show>
                                        <span class="suggest-name">
                                            {c().mention ? "$" : ""}
                                            {c().cmd.name}
                                        </span>
                                        <Show when={c().cmd.args && !c().mention}>
                                            <span class="suggest-args">{c().cmd.args}</span>
                                        </Show>
                                        {/* /compact and the like answer without the model: what's attached would be lost, so the server refuses it. */}
                                        <Show when={c().cmd.noAttachments && !c().mention && p.attachments} fallback={<span class="suggest-desc">{c().cmd.description}</span>}>
                                            <span class="suggest-desc warn">Send attachments on their own</span>
                                        </Show>
                                    </>
                                )}
                            </Match>
                            <Match when={item.kind === "resource" && item}>
                                {(r) => (
                                    <>
                                        <Database size={13} class="suggest-icon" aria-label="MCP resource" />
                                        <span class="suggest-name truncate">
                                            {r().res.server}:{r().res.uri}
                                        </span>
                                        <span class="suggest-desc">{r().res.title ?? (r().res.name !== r().res.uri ? r().res.name : r().res.description)}</span>
                                    </>
                                )}
                            </Match>
                            <Match when={item.kind === "task" && item}>
                                {(t) => (
                                    <>
                                        <Lightbulb size={13} class="suggest-icon" aria-label="Suggested task" />
                                        <span class="suggest-name file truncate">{t().task.title}</span>
                                        <span class="suggest-desc">{t().task.done}</span>
                                    </>
                                )}
                            </Match>
                            <Match when={item.kind === "file" && item}>
                                {(f) => (
                                    <>
                                        {f().path.endsWith("/") ? <Folder size={13} class="suggest-icon" /> : <FileText size={13} class="suggest-icon" />}
                                        <span class="suggest-name file truncate">{fileName(f().path)}</span>
                                        <span class="suggest-desc">{fileDir(f().path)}</span>
                                    </>
                                )}
                            </Match>
                        </Switch>
                    </button>
                )}
            </For>
            <Show when={p.status}>
                <div class="suggest-empty" role="status">
                    {p.status === "loading" ? "Searching…" : p.status === "empty" ? (p.searchedResources ? "No matching files or resources" : "No matching files") : p.status === "no-skills" ? (
                        <>No skills yet. Add one as <span class="mono">&lt;name&gt;/SKILL.md</span> in <span class="mono">~/.cavvy/skills</span> or the project's <span class="mono">.cavvy/skills</span>.</>
                    ) : "Could not search files"}
                </div>
            </Show>
        </div>
    );
}
