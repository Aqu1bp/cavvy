
import { JsonFileError } from "../../config/settings";
import { RpcError } from "../../util/rpc-error";
import { McpApprovalError } from "../../mcp/approval";

/** A refusal from the MCP core, or a local settings file that can't be updated, is the client's to show. */
export function mcpError(e: unknown): unknown {
    if (e instanceof McpApprovalError) return new RpcError(e.message, e.code);
    if (e instanceof JsonFileError) return new RpcError(e.message, "settings");
    return e;
}
