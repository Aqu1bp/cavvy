import type { DevicesMethods } from "../protocol";
import { simulatorCall, oneOf, str, optNum, parseSimulatorInput, num, browserCall } from "./args";
import { RpcError } from "../../util/rpc-error";
import { onServer } from "../../config/role";
import { askForAccess, computerAccess, helperLikely } from "../../computer/helper";
import type { ScreenFrame } from "../../simulator/session";
import type { HandlersFor } from "./handler";

export const devices = {
    async "computer.access"(engine, client, p) {
        if (!helperLikely() || onServer()) return { available: false };
        // Not when it can't be had (a build that fails says so to the agent that tries).
        return { available: true, ...(p.look === true ? await computerAccess().catch(() => ({})) : {}) };
    },
    async "computer.ask"(engine, client, p) {
        if (!oneOf(p.what, ["screen", "control"])) throw new RpcError("what must be screen or control", "invalid");
        if (!helperLikely() || onServer()) throw new RpcError("Computer use isn't available here.");
        await askForAccess(p.what);
        return null;
    },
    async "simulator.state"(engine, client, p) {
        return await simulatorCall(() => engine.runtime(p.id).simulator.refresh());
    },
    async "simulator.watch"(engine, client, p) {
        const rt = engine.runtime(p.id);
        const side = typeof p.side === "number" && Number.isFinite(p.side) ? p.side : undefined;
        const send = (f: ScreenFrame, frameId: string, video?: { key: boolean; sets?: string[] }) => client.send({ type: "simulator.frame", sessionId: rt.id, frameId, data: f.data, width: f.width, height: f.height, ...(video ? { video } : {}) });
        return await simulatorCall(() => rt.simulator.watch(client, send, side, p.video === true ? (v, frameId) => send(v, frameId, { key: v.key, ...(v.sets ? { sets: v.sets } : {}) }) : undefined));
    },
    async "simulator.unwatch"(engine, client, p) {
        engine.runtimes.get(str(p.id, "id"))?.simulator.unwatch(client);
        return null;
    },
    async "simulator.ack"(engine, client, p) {
        engine.runtimes.get(str(p.id, "id"))?.simulator.ack(client, str(p.frameId, "frameId"));
        return null;
    },
    async "simulator.input"(engine, client, p) {
        const input = parseSimulatorInput(p.input);
        if (!input) throw new RpcError("Bad simulator input");
        await simulatorCall(() => engine.runtime(p.id).simulator.input(input));
        return null;
    },
    async "simulator.command"(engine, client, p) {
        const command = str(p.command, "command");
        if (command !== "select" && command !== "boot" && command !== "shutdown" && command !== "take_control") throw new RpcError("Unknown simulator command");
        return await simulatorCall(() => engine.runtime(p.id).simulator.command(command, typeof p.udid === "string" ? p.udid : undefined));
    },
    async "browser.state"(engine, client, p) {
        const id = str(p.id, "id");
        const browser = engine.browsers.requireBrowser(client, id);
        return engine.browsers.browserState(id, browser);
    },
    async "browser.watch"(engine, client, p) {
        const id = str(p.id, "id");
        const browser = engine.browsers.requireBrowser(client, id);
        // The pane's size, its scale: the page is sized to it.
        let shownTab: number | undefined;
        browser.watch(client, (f, frameId) => {
            // The first picture can beat the debounced tab announcement. Publish its tab first.
            if (shownTab !== f.tab) {
                shownTab = f.tab;
                client.send({ type: "browser.state", sessionId: id, state: engine.browsers.browserState(id, browser) });
            }
            client.send({ type: "browser.frame", sessionId: id, frameId, tab: f.tab, data: f.data, width: f.width, height: f.height });
        }, { width: num(p.width, 0), height: num(p.height, 0), scale: num(p.scale, 1) }, p.adapt === true);
        return engine.browsers.browserState(id, browser);
    },
    async "browser.unwatch"(engine, client, p) {
        engine.browsers.browserFor(client, str(p.id, "id"))?.unwatch(client);
        return null;
    },
    async "browser.ack"(engine, client, p) {
        engine.browsers.browserFor(client, str(p.id, "id"))?.ack(client, str(p.frameId, "frameId"), Math.min(Math.max(num(p.trip, 0), 0), 10_000));
        return null;
    },
    async "browser.input"(engine, client, p) {
        const browser = engine.browsers.requireBrowser(client, p.id, true);
        await browser.input(p.input, optNum(p.tab));
        return null;
    },
    async "browser.command"(engine, client, p) {
        const browser = engine.browsers.requireBrowser(client, p.id, true);
        await browserCall(() => browser.command({ command: str(p.command, "command"), url: typeof p.url === "string" ? p.url : undefined, tab: optNum(p.tab) }));
        return browser.state();
    },
    async "browser.choose"(engine, client, p) {
        const browser = engine.browsers.requireBrowser(client, p.id, true);
        await browserCall(() => browser.choose(optNum(p.index), optNum(p.tab), optNum(p.list)));
        return null;
    },
    async "browser.typing"(engine, client, p) {
        return { kind: await engine.browsers.requireBrowser(client, p.id).typing(p.reveal === true, optNum(p.tab)) };
    },
    async "browser.find"(engine, client, p) {
        return await browserCall(() => engine.browsers.requireBrowser(client, p.id).find(str(p.query, "query"), num(p.step, 0), optNum(p.tab)));
    },
    async "browser.dialog"(engine, client, p) {
        const accept = p.accept;
        if (typeof accept !== "boolean") throw new RpcError("accept must be a boolean");
        const browser = engine.browsers.requireBrowser(client, p.id, true);
        await browserCall(() => browser.answerDialog(accept, typeof p.text === "string" ? p.text : undefined, optNum(p.tab)));
        return null;
    },
} satisfies HandlersFor<keyof DevicesMethods>;
