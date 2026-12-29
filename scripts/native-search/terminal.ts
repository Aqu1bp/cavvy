/** A private PTY transcript. An exit is sent only after the emulator acknowledged its last output.
 * A restart must retire the first shell before requesting a different one. No command reaches a shell. */
export function terminalProbe() {
    const data = "session ready ✓\r\n";
    let id: string | undefined;
    let opens = 0;
    let chars = 0;
    const seen = new Set<string>();
    return (json: string, deliver: (json: string) => void) => {
        if (!json.includes('"terminal.')) return false;
        const call = JSON.parse(json);
        if (!call.method?.startsWith("terminal.")) return false;
        const p = call.params;
        const reply = (message: object) => setTimeout(() => deliver(JSON.stringify(message)), 0);
        if (call.method === "terminal.list") reply({ id: call.id, result: [] });
        else if (call.method === "terminal.open") {
            if (id || !p.id || !p.cwd || p.login || p.signIn || seen.has(p.id) || opens >= 2) throw new Error("Unexpected shell");
            seen.add(p.id);
            opens++;
            id = p.id;
            chars = 0;
            reply({ id: call.id, result: { id, cwd: p.cwd } });
            reply({ event: { type: "terminal.data", id, data, pos: data.length } });
        } else {
            if (p.id !== id) throw new Error("Wrong terminal");
            if (call.method === "terminal.ack") {
                chars += p.chars;
                if (chars !== data.length) throw new Error("Wrong output length");
                reply({ event: { type: "terminal.exit", id, exitCode: opens === 1 ? 17 : 0 } });
            } else if (call.method === "terminal.close") {
                if (chars !== data.length) throw new Error("Closed before drawing");
                id = undefined;
            } else if (call.method !== "terminal.resize" && call.method !== "terminal.write") throw new Error("Unexpected terminal call");
            reply({ id: call.id, result: null });
        }
        return true;
    };
}

export async function checkTerminal(probe: typeof terminalProbe) {
    const send = WebSocket.prototype.send;
    const answer = probe();
    let closed = 0;
    WebSocket.prototype.send = function (message) {
        if (typeof message !== "string" || !answer(message, (data) => this.dispatchEvent(new MessageEvent("message", { data })))) return send.call(this, message);
        if (JSON.parse(message).method === "terminal.close") closed++;
    };
    const wait = async (code: number) => {
        for (let i = 0; i < 500; i++) {
            const status = document.querySelector<HTMLElement>(".terminal-screen .tty-ended");
            if (status?.offsetHeight && status.innerText.includes(`Shell exited (${code})`)) return status;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing terminal exit " + code);
    };
    try {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "`", code: "Backquote", ctrlKey: true, bubbles: true, cancelable: true }));
        (await wait(17)).querySelector("button")!.click();
        await wait(0);
        document.querySelector<HTMLButtonElement>(".terminal-tab-close")!.click();
        return closed === 2 && !document.querySelector(".terminal-screen");
    } finally {
        WebSocket.prototype.send = send;
    }
}

/** Exercise the real editor and cancel it without saving or starting a command. */
export async function checkScripts(proposed: boolean) {
    const wait = async (selector: string) => {
        for (let i = 0; i < 500; i++) {
            const el = document.querySelector<HTMLElement>(selector);
            if (el?.offsetHeight) return el;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing script control " + selector);
    };
    (await wait('button[aria-label="Add script"]')).click();
    const name = await wait('#script-form [placeholder="dev"]') as HTMLInputElement;
    const command = await wait("#script-form input.mono") as HTMLInputElement;
    const save = await wait('button[form="script-form"]') as HTMLButtonElement;
    const type = (field: HTMLInputElement, value: string) => {
        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    if (!save.disabled) throw new Error("Empty script accepted");
    type(name, "Verify");
    type(command, "echo draft");
    if (save.disabled) throw new Error("Missing script fields");
    type(command, "echo \u202edraft");
    if (proposed && (!save.disabled || !(await wait("#script-form [role=alert]")).textContent?.includes("control characters"))) {
        throw new Error("Script with a control character accepted");
    }
    type(command, "echo fixed");
    (await wait("#script-form .script-icons button:nth-child(2)")).click();
    if (save.disabled || name.value !== "Verify" || command.value !== "echo fixed" || document.querySelector('#script-form [aria-checked="true"]')?.textContent?.trim() !== "Test") {
        throw new Error("Lost the edited script");
    }
    (await wait('[role=dialog]:has(#script-form) .dlg-close')).click();
    return !document.getElementById("script-form");
}
