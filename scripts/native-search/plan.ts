// The plan exists on the test client's socket only. Simulate an existing
// document and prevent both a real write and a real checkout.
import type { PlanInfo, PlanInteraction } from "../../src/server/protocol";

export function planPreview(sessionId: string) {
    const title = "Review the release", plan = "# " + title + "\n\nCheck the notes.";
    const prompt: PlanInteraction = { kind: "plan", id: "plan-check", toolId: "notes", plan };
    const info: PlanInfo = {
        id: "notes", title, plan, pending: true, cwd: "/example/project", home: "/example/cavvy",
        mode: "default", modeWhy: "Ask", savePath: "/example/cavvy/notes.md",
        git: { main: "/example/project", base: "main", branch: "review/notes" },
    };
    return {
        event(show = true) {
            const ops = [{ op: "state", patch: { interactions: show ? [prompt] : [] } }];
            return JSON.stringify({ event: { type: "session.ops", sessionId, seq: show ? 22_001 : 22_002, ops } });
        },
        reply(json: string) {
            if (!json.includes('"session.planInfo"') && !json.includes('"session.savePlan"') && !json.includes('"session.implementPlan"')) return;
            const { id, method, params } = JSON.parse(json);
            if (params.id !== sessionId || params.toolId !== info.id) throw new Error("Wrong plan");
            if (method === "session.planInfo") return JSON.stringify({ id, result: info });
            if (method !== "session.savePlan" || params.path !== info.savePath || params.replace) throw new Error("Unexpected plan action");
            return JSON.stringify({ id, error: { code: "file_exists", message: "That file exists." } });
        },
    };
}

export async function checkPlan(ws: WebSocket, id: string, preview: typeof planPreview) {
    const plan = preview(id);
    const send = ws.send;
    const own = Object.hasOwn(ws, "send");
    const fire = (data: string) => ws.dispatchEvent(new MessageEvent("message", { data }));
    const button = (selector: string, label?: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(selector))
        .find((b) => b.getClientRects().length && !b.disabled && (!label || b.innerText.trim() === label));
    const submit = 'button[form="plan-save-form"]';
    const field = () => document.querySelector<HTMLInputElement>("#plan-save-form input");
    const wait = async (check: () => unknown, where: string) => {
        for (let n = 0; n < 500; n++) {
            if (check()) return;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing plan " + where);
    };
    ws.send = function (message) {
        const data = typeof message === "string" && plan.reply(message);
        if (!data) return send.call(ws, message);
        queueMicrotask(() => fire(data));
    };
    try {
        fire(plan.event());
        const save = () => button('.dock-actions [title="Save as Markdown"]');
        await wait(save, "action");
        save()!.click();
        await wait(() => field()?.value === "/example/cavvy/notes.md", "path");
        button(submit, "Save")!.click();
        await wait(() => button(submit, "Replace"), "overwrite question");
        button(".plan-quick button", "This project")!.click();
        await wait(() => button(submit, "Save") && field()?.value === "/example/project/plans/notes.md", "new destination");
        button(".dlg button", "Cancel")!.click();
        await wait(() => !field(), "dismissal");
        fire(plan.event(false));
        await wait(() => !save(), "clear");
    } finally {
        if (own) ws.send = send;
        else Reflect.deleteProperty(ws, "send");
    }
}

export const planInWindow = `(ws, id) => (${checkPlan})(ws, id, ${planPreview})`;
