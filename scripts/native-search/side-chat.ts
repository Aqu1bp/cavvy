// Run last on the isolated demo server. The first refusal is local to
// this window, the accepted question goes to the demo's mock provider.
export async function checkSideChat(proposed: boolean) {
    const wait = async <E extends HTMLElement>(selector: string, ready: (e: E) => boolean = () => true) => {
        for (let i = 0; i < 500; i++) {
            for (const e of document.querySelectorAll<E>(selector)) if (e.offsetHeight && ready(e)) return e;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing side chat control " + selector);
    };
    const send = WebSocket.prototype.send;
    const question = "/help with this line";
    let messages = 0;
    WebSocket.prototype.send = function (message) {
        if (typeof message === "string" && message.includes('"session.send"')) {
            const { id, params } = JSON.parse(message);
            if (!params.literal || params.text !== question) throw new Error("Unexpected side chat question");
            if (++messages === 1 && proposed) {
                const data = JSON.stringify({ id, error: { code: "invalid", message: "Question refused" } });
                setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data })), 100);
                return;
            }
        }
        return send.call(this, message);
    };
    const ask = async (box: string, text?: string) => {
        const input = await wait<HTMLTextAreaElement>(box + " .composer-field textarea");
        input.focus();
        if (text !== undefined) {
            input.value = text;
            input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        } else if (input.value !== question) throw new Error("Lost first question");
        (await wait<HTMLButtonElement>(box + " .send-btn:not(.send-stop)", (e) => !e.disabled)).click();
    };
    try {
        (await wait("[data-session-id] .srow-main")).click();
        await ask(".composer-root:not(.aside)", "/btw");
        await ask(".sc-empty", question);
        if (proposed) {
            await wait(".sc-body:not(.sc-empty) textarea");
            await ask(".sc-body");
        }
        (await wait(".sc-back:not([disabled])")).click();
        await wait('button[aria-label="Remove Side chat answer"]');
        // The earlier checks have their own Undo notices. Dismissing one
        // can reveal another from the queue. Clear them before this discard.
        for (let i = 0; i < 20; i++) {
            const close = document.querySelector<HTMLButtonElement>(".toast .toast-close");
            if (!close) break;
            close.click();
        }
        if (document.querySelector(".toast")) throw new Error("Earlier notices still showing");
        // Bring back can appear while the last status update is in flight.
        // Wait for the chat and the parent tab to agree that work has stopped.
        await wait(".sc-body .send-btn:not(.send-stop)");
        await wait('[role="tab"][aria-selected="true"][aria-label="Side chat"]');
        (await wait('button[aria-label="Discard side chat"]')).click();
        await wait(".sc-empty");
        (await wait(".toast-action", (e) => e.innerText.trim() === "Undo" &&
            e.closest(".toast")?.querySelector(".toast-msg")?.textContent?.trim() === "Side chat closed")).click();
        await wait(".sc-back:not([disabled])");
        return messages === (proposed ? 2 : 1);
    } finally {
        WebSocket.prototype.send = send;
    }
}
