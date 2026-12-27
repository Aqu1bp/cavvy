// The draft stays in Swift. A new input supersedes both the visible edits
// and the task that searched for them, even if it was on a different machine.
import { createComputed, createSignal, on, onCleanup } from "solid-js";
import { completionEdit, completionToken, createCompletions, type CommandCache, type MenuItem } from "../../../../gui/src/lib/completions";
import { completionSource } from "../../../../gui/src/state/completions";
import { act } from "../act";
import { boxFor, going } from "../composer";
import { forgets } from "../hub";
import { view } from "../view";

// Reuse the list across short-lived menus, scoped to its machine and project.
const cache: CommandCache = new Map();
forgets.add((machine) => { for (const k of cache.keys()) if (k.startsWith(machine + "\0")) cache.delete(k); });

function label(item: MenuItem) {
    switch (item.kind) {
        case "file": return { kind: item.kind, name: item.path };
        case "resource": return { kind: item.kind, name: item.res.title ?? item.res.name, detail: item.res.server };
        case "task": return { kind: item.kind, name: item.task.title, detail: item.task.done };
        case "command": return { kind: item.cmd.skill ? "skill" : "command", name: (item.mention ? "$" : "/") + item.cmd.name, detail: item.cmd.description };
    }
}

view<{ id?: string; draft: string }>("completions", ({ id, draft }, key) => {
    const [shown, setShown] = createSignal<object>({});
    let input: { rev: number; text: string; cursor: number } | undefined;
    let token: ReturnType<typeof completionToken>;
    const menu = createCompletions({
        mode: "pace", cache,
        show({ items, status }) {
            if (!input || !token) return setShown({});
            const { text, rev } = input, t = token;
            const picks = items.slice(0, 40).map((m) => ({ ...label(m), ...completionEdit(m, t, text) }));
            const error = status === "error" ? "Could not search files" : status === "commands-error" ? "Could not load commands" : undefined;
            setShown({ rev, start: t.start, end: t.end, picks, error });
        },
    });
    createComputed(on(() => {
        const box = boxFor(id);
        if (box.key() !== draft || box.card() || (!id && going() !== undefined)) return;
        return completionSource(id);
    }, (source) => { if (menu.connect(source)) menu.update(token, false); }));
    act({
        [`complete:${key}`]: ({ rev, text, cursor }) => {
            input = { rev, text, cursor };
            token = completionToken(text, cursor);
            menu.update(token);
        },
    });
    onCleanup(menu.dispose);
    return shown;
});
