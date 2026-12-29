import { expect, test } from "bun:test";
import { createRoot } from "../gui/node_modules/solid-js";
import type { Rpc } from "../gui/src/lib/rpc";
import { createServerForm } from "../gui/src/lib/server-form";

const key = { host: "demo.example", fingerprints: ["sample"] };

test("only the exact key offer on the original connection can continue server setup", async () => {
    await createRoot(async (dispose) => {
        const sent: object[] = [];
        let listeners = 0, notices = 0;
        const makeLink = () => ({
            onEvent() {
                listeners++;
                return () => listeners--;
            },
            async call(method: string, params: any) {
                sent.push(params);
                if (params.trust) return { status: "added", name: "build" };
                return { status: "unknown-host", unknown: key };
            },
        } as unknown as Rpc);
        let link = makeLink();
        const s = createServerForm(() => link, () => { notices++; }, "desktop", () => { throw new Error("Unexpected late error"); });
        try {
            await s.add();
            s.setName("build");
            s.setDestination("demo.example");
            const first = s.add();
            expect(s.reset()).toBe(false);
            await s.add();
            await first;
            expect(sent).toEqual([{ name: "build", destination: "demo.example" }]);
            expect(s.step().at).toBe("trust");
            expect(listeners).toBe(0);
            s.setDestination("other.example");
            expect(s.destination()).toBe("demo.example");
            await s.add({ ...key });
            await s.add();
            expect(sent).toHaveLength(1);
            link = makeLink();
            await s.add(key);
            expect(sent).toHaveLength(1);
            expect(s.step().at).toBe("failed");
            s.back();
            await s.add();
            await s.add(key);
            expect(s.step().at).toBe("sync");
            expect(sent[2]).toEqual({ name: "build", destination: "demo.example", trust: key.fingerprints });
            // Dismissing the choice lists the server without opting into sync.
            expect(s.reset()).toBe(true);
            await s.sync(true);
            expect(sent).toHaveLength(3);
            expect(notices).toBe(1);
            expect(s.ready()).toBe(false);
            expect(listeners).toBe(0);
        } finally { dispose(); }
    });
});
