import type { PhonesMethods } from "../protocol";
import { num, str } from "./args";
import { RpcError } from "../../util/rpc-error";
import type { HandlersFor } from "./handler";

export const phones = {
    async "phones.state"(engine, client, p) {
        return engine.machines.phones?.state() ?? { phones: [] };
    },
    async "phones.showCode"(engine, client, p) {
        // Off with the window that shows it.
        engine.machines.codeShownBy = client;
        try {
            await engine.machines.phoneLink().showCode();
            // Gone while it was made.
            if (engine.machines.codeShownBy === client && !engine.clients.has(client)) engine.machines.phones?.hideCode();
        } catch (e) {
            throw e instanceof RpcError ? e : new RpcError((e as Error).message, "failed");
        }
        return engine.machines.phoneLink().state();
    },
    async "phones.hideCode"(engine, client, p) {
        // Another window's stays on its screen.
        if (engine.machines.codeShownBy && engine.machines.codeShownBy !== client && engine.clients.has(engine.machines.codeShownBy)) return null;
        engine.machines.phones?.hideCode();
        return null;
    },
    async "phones.remove"(engine, client, p) {
        try {
            await engine.machines.removePhone(str(p.id, "id"));
        } catch (e) {
            throw e instanceof RpcError ? e : new RpcError((e as Error).message, "failed");
        }
        return null;
    },
    async "phones.allow"(engine, client, p) {
        try {
            const by = client.signedInAs ? { machine: client.signedInAs, pairedAt: num(p.pairedAt, 0) } : undefined;
            return await engine.machines.phoneLink().allow({ id: str(p.id, "id"), name: str(p.name, "name") }, by);
        } catch (e) {
            throw e instanceof RpcError ? e : new RpcError((e as Error).message, (e as { code?: string }).code === "removed" ? "removed" : "failed");
        }
    },
    async "phones.leave"(engine, client, p) {
        if (client.signedInAs) engine.machines.phones?.machineGone(client.signedInAs);
        return null;
    },
} satisfies HandlersFor<keyof PhonesMethods>;
