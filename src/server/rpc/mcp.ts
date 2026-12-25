import type { McpMethods } from "../protocol";
import type { McpListInfo } from "../../mcp/info";
import { Runtime } from "../runtime";
import { mcpError } from "./errors";
import { str, optStr } from "./args";
import { RpcError } from "../../util/rpc-error";
import { SignInReplaced } from "../../mcp/manager";
import { deliverCallback } from "../../mcp/oauth";
import { McpApprovalError } from "../../mcp/approval";
import { redact } from "../../util/redact";
import { searchResources } from "../../mcp/mentions";
import type { HandlersFor } from "./handler";

async function decide(rt: Runtime, name: string, how: "reject" | "revoke"): Promise<McpListInfo> {
    rt.ws.mustTrust();
    try {
        await rt.ws.mcp[how](name);
    } catch (e) {
        throw mcpError(e);
    }
    return rt.ws.mcpList(rt);
}

export const mcp = {
    async "mcp.callback"(engine, client, p) {
        // Whole or not at all: a cut one would be another answer.
        const query = str(p.query, "query");
        if (query.length > 4000) return { status: 400 };
        const took = deliverCallback(query);
        return { status: took === undefined ? 404 : took ? 200 : 400 };
    },
    async "session.mcp"(engine, client, p) {
        const rt = engine.runtime(p.id);
        await rt.ws.mcp.sync();
        return rt.ws.mcpList(rt, optStr(p.name));
    },
    async "session.mcpApprove"(engine, client, p) {
        const rt = engine.runtime(p.id);
        rt.ws.mustTrust();
        const name = str(p.name, "name");
        const fingerprint = str(p.fingerprint, "fingerprint");
        try {
            const st = await rt.ws.mcp.approve(name, fingerprint);
            void rt.ws.mcp.start(st);
            return { approved: true, list: rt.ws.mcpList(rt) };
        } catch (e) {
            // What the card showed isn't what would run now: nothing saved, here's what would.
            if (e instanceof McpApprovalError && e.code === "changed") return { approved: false, list: rt.ws.mcpList(rt) };
            throw mcpError(e);
        }
    },
    async "session.mcpReject"(engine, client, p) {
        return await decide(engine.runtime(p.id), str(p.name, "name"), "reject");
    },
    async "session.mcpRevoke"(engine, client, p) {
        return await decide(engine.runtime(p.id), str(p.name, "name"), "revoke");
    },
    async "session.mcpReconnect"(engine, client, p) {
        const rt = engine.runtime(p.id);
        const name = str(p.name, "name");
        // It answers once the configuration is read again; the status follows in session events.
        await rt.ws.mcp.refresh();
        if (!rt.ws.mcp.servers.has(name)) throw new RpcError(`There's no MCP server named "${name}" here.`, "unknown");
        void rt.ws.mcp.reconnect(name).catch(() => undefined);
        return rt.ws.mcpList(rt);
    },
    async "session.mcpSignIn"(engine, client, p) {
        const rt = engine.runtime(p.id);
        const name = str(p.name, "name");
        await rt.ws.mcp.refresh();
        if (!rt.ws.mcp.servers.has(name)) throw new RpcError(`There's no MCP server named "${name}" here.`, "unknown");
        // Answered with the link as soon as there is one; the sign-in itself goes on in the browser.
        let shown!: (url: string) => void;
        const link = new Promise<string>((r) => (shown = r));
        const done = rt.ws.mcp.signIn(name, (url) => shown(url));
        done.then(
            (st) => rt.notice(st.status === "connected" ? `Signed in to ${name}: connected.` : `Signed in to ${name}, but it didn't connect${st.error ? `: ${redact(st.error.split("\n")[0]!)}` : "."}`, st.status === "connected" ? "info" : "warn"),
            (e) => e instanceof SignInReplaced || rt.notice(`Sign-in to ${name} didn't finish: ${redact((e as Error).message)}`, "error"),
        );
        try {
            return { url: await Promise.race([link, done.then(() => { throw new RpcError("The sign-in finished without a link to open.", "mcp"); })]) };
        } catch (e) {
            const m = mcpError(e);
            throw m instanceof RpcError ? m : new RpcError(redact((e as Error).message), "mcp");
        }
    },
    async "session.mcpSignOut"(engine, client, p) {
        const rt = engine.runtime(p.id);
        const name = str(p.name, "name");
        await rt.ws.mcp.signOut(name);
        return rt.ws.mcpList(rt);
    },
    async "session.mcpResources"(engine, client, p) {
        const rt = engine.runtime(p.id);
        return searchResources(rt.ws.mcp.resourceList(), str(p.query ?? "", "query"), 8).map(({ server, uri, name, title, description, mention }) => ({ server, uri, name, ...(title ? { title } : {}), ...(description ? { description } : {}), mention }));
    },
} satisfies HandlersFor<keyof McpMethods>;
