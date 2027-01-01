// Run inside an isolated test window. Send a machine update while its first
// list is in flight, then restore the sidebar and bring the machine back.
export async function checkMachines(ws: WebSocket) {
    const send = ws.send;
    const overridden = Object.hasOwn(ws, "send");
    const emit = (data: unknown) => ws.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
    const wait = async (ready: () => unknown) => {
        for (let i = 0; i < 500; i++) {
            if (ready()) return;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(String(ready));
    };
    const row = () => document.querySelector(".sidebar .server-row");
    const button = (which: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${which} sidebar"]`);
    const machine = { name: "Build machine", state: "connected", sessions: [] };
    let called = false;
    ws.send = function (message) {
        if (typeof message !== "string" || !message.includes('"servers.overview"')) return send.call(this, message);
        const { id } = JSON.parse(message);
        called = true;
        queueMicrotask(() => {
            emit({ event: { type: "servers.overview", machine: { ...machine, state: "unreachable" }, seq: 2 } });
            emit({ id, result: { machines: [machine], seq: 1 } });
        });
    };
    try {
        emit({ event: { type: "servers.changed", count: 1 } });
        await wait(() => called && row()?.textContent?.includes("Can't reach it"));
        if (!row()?.textContent?.includes(machine.name)) throw new Error("Wrong server");
        button("Hide")!.click();
        await wait(() => button("Show") && !row());
        button("Show")!.click();
        await wait(() => row()?.textContent?.includes("Can't reach it"));
        if (document.querySelectorAll(".sidebar .server-row").length !== 1) throw new Error("Duplicated server");
        emit({ event: { type: "servers.overview", machine, seq: 3 } });
        await wait(() => !row());
        emit({ event: { type: "servers.changed", count: 0 } });
    } finally {
        if (overridden) ws.send = send;
        else Reflect.deleteProperty(ws, "send");
    }
}
