
import { approvalMeaning } from "../mcp/approval";
import { paths } from "../config/paths";
import { trustedByUser } from "../config/trust";
import type { McpListInfo } from "../mcp/info";
import { Runtime } from "./runtime";
import { redact } from "../util/redact";
import { visible } from "../util/visible";
import type { McpStatus } from "./protocol";
import { loadSkills, sameSkills } from "../agent/skills";
import { loadCustomCommands } from "../agent/custom-commands";
import { loadSettings, loadedUnreadable } from "../config/settings";
import { Engine } from "./engine";
import type { Skill } from "../agent/skills";
import type { CustomCommand } from "../agent/custom-commands";
import { FileIndex } from "../input/mentions";
import { McpManager } from "../mcp/manager";
import type { Settings } from "../config/settings";
import { tildePath } from "../util/files";
import { RpcError } from "../util/rpc-error";

/** Why nothing of a session can run: the folder it works in isn't there. */
export function folderGone(cwd: string): RpcError {
    return new RpcError(`This session's folder is gone. Put ${tildePath(cwd)} back to go on.`, "folder_missing");
}

export class Workspace {
    settings: Settings;
    mcp: McpManager;
    files: FileIndex;
    commands: CustomCommand[];
    skills: Skill[];
    private skillsReadAt = Date.now();

    constructor(
        private engine: Engine,
        readonly cwd: string,
        public trusted: boolean,
        /** Its folder is gone: one session's own, to be read (Engine.openSession). Nothing of it runs. */
        readonly absent = false,
    ) {
        this.settings = loadSettings(cwd, { trusted });
        this.mcp = this.startMcp();
        this.files = new FileIndex(cwd);
        this.commands = loadCustomCommands(cwd, trusted);
        this.skills = loadSkills(cwd, trusted);
    }

    private startMcp(): McpManager {
        const mcp = new McpManager(this.cwd, () => this.settings, this.trusted, () => (this.settings = loadSettings(this.cwd, { trusted: this.trusted })), true);
        mcp.onChange = () => this.engine.workspaceChanged(this);
        mcp.load();
        if (!this.absent) void mcp.startAll();
        return mcp;
    }

    /** The skills, read again when the last read is a couple of seconds old, so a new SKILL.md shows up without a restart. */
    freshSkills(): Skill[] {
        if (Date.now() - this.skillsReadAt > 2000) {
            this.skills = sameSkills(this.skills, loadSkills(this.cwd, this.trusted));
            this.skillsReadAt = Date.now();
        }
        return this.skills;
    }

    /**
     * Read again unless a settings file can't be read just now (false, and nothing changes): for what must not go on
     * under fewer rules than the files hold.
     */
    reloadReadable(): boolean {
        const settings = loadSettings(this.cwd, { trusted: this.trusted });
        if (loadedUnreadable(settings)) return false;
        this.reload(settings);
        return true;
    }

    reload(settings = loadSettings(this.cwd, { trusted: this.trusted })) {
        this.settings = settings;
        this.commands = loadCustomCommands(this.cwd, this.trusted);
        this.skills = loadSkills(this.cwd, this.trusted);
        this.engine.workspaceChanged(this);
    }

    /** Trusted later on: project settings, servers and commands take effect. */
    async trust() {
        if (this.trusted) {
            // Trusted for this session only (it had nothing to protect when opened): now the user's word too, which
            // approving its .mcp.json servers needs, and enableAllProjectMcpServers looks for.
            await this.mcp.sync();
            this.engine.workspaceChanged(this);
            return;
        }
        this.trusted = true;
        const old = this.mcp;
        this.settings = loadSettings(this.cwd, { trusted: true });
        this.commands = loadCustomCommands(this.cwd, true);
        this.skills = loadSkills(this.cwd, true);
        this.mcp = this.startMcp();
        await old.closeAll().catch(() => undefined);
        this.engine.workspaceChanged(this);
    }

    /** For every session's state: no fingerprints, no configuration, bounded (session.mcp has the rest). */
    mcpStatus(): McpStatus[] {
        return [...this.mcp.servers.values()].slice(0, MAX_MCP_STATUS).map((s) => ({
            name: s.name,
            status: s.status,
            tools: s.tools.length,
            // No empty fields (they'd travel as null).
            ...((s.resources?.length ?? 0) + (s.templates?.length ?? 0) ? { resources: (s.resources?.length ?? 0) + (s.templates?.length ?? 0) } : {}),
            ...(s.prompts?.length ? { prompts: s.prompts.length } : {}),
            error: s.error ? visible(redact(s.error.split("\n")[0]!)).text.slice(0, 500) : undefined,
            source: s.source,
            // No fingerprint here; and no empty fields (they'd travel as null).
            approval: s.approval && { state: s.approval.state, ...(s.approval.reason ? { reason: s.approval.reason } : {}), ...(s.approval.viaAll ? { viaAll: true } : {}) },
        }));
    }

    /** The folder's servers for `rt`'s card and list: what approving means depends on the session's provider. */
    mcpList(rt: Runtime, name?: string): McpListInfo {
        let servers;
        let omitted = 0;
        if (name !== undefined) {
            const one = this.mcp.describe(name);
            if (!one) throw new RpcError(`There's no MCP server named "${name}" here.`, "unknown");
            servers = [one];
        } else ({ servers, omitted } = this.mcp.list());
        const userTrusted = trustedByUser(this.cwd);
        return { servers, omitted, trusted: this.trusted, userTrusted, savedIn: paths.localSettings(this.cwd), meaning: approvalMeaning(rt.model?.provider, userTrusted) };
    }

    /** Approving, rejecting and revoking need the folder trusted, whatever the client sends. */
    mustTrust() {
        if (!this.trusted) throw new RpcError("This folder isn't trusted, so its .mcp.json isn't read and its servers can't be approved. Trust the folder first.", "untrusted");
    }
}

export const MAX_MCP_STATUS = 100;
