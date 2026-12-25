import type { SessionTurnMethods } from "../protocol";
import { dialogOf } from "../drafting";
import { str, optId, optStr, text, num, optText, oneOf, optBool, fields, strings } from "./args";
import { findRecipe, signInRecipes } from "../../agent/sign-in-recipes";
import { RpcError } from "../../util/rpc-error";
import { cavvyHome } from "../../config/paths";
import { isEffort } from "../../config/settings";
import { isFollowUp } from "../../agent/queue-store";
import { PERMISSION_MODES } from "../../permissions/modes";
import { defaultPlanPath, planName, writePlanFile } from "../plans";
import type { AttachedPart } from "../../providers/types";
import { checkMedia, fileSaver, checkFiles, toWire, checkImages } from "../attachments";
import type { HandlersFor } from "./handler";

export const sessionTurn = {
    async "session.send"(engine, client, p) {
        const rt = engine.runtime(p.id);
        if (p.mode !== undefined && !isFollowUp(p.mode)) throw new RpcError("mode must be steer or queue", "invalid");
        if (p.images !== undefined && p.images !== null && !Array.isArray(p.images)) throw new RpcError("images must be a list", "invalid");
        const images = checkImages(p.images ?? []);
        const attached: AttachedPart[] = [...images, ...checkFiles(p.files, fileSaver(rt.ws.cwd, rt.id))];
        checkMedia(attached);
        const aside = engine.flags.aside(rt.id);
        const sent = await rt.send(str(p.text ?? "", "text"), attached.length ? attached : undefined, p.literal === true, p.mode);
        // Only once it's taken: a message refused (a mistyped command, a PDF the model can't read) leaves the session where it was.
        engine.remember(rt.session.meta.from ?? rt.ws.cwd);
        engine.flags.backInPlay(rt, aside);
        return sent;
    },
    async "session.interrupt"(engine, client, p) {
        engine.runtime(p.id).interrupt();
        return null;
    },
    async "session.respond"(engine, client, p) {
        if (engine.handoff.implementing.has(str(p.id, "id"))) throw new RpcError("This plan is being taken to a worktree. Wait for that to finish before answering it.", "busy");
        engine.runtime(p.id).respond(str(p.interactionId, "interactionId"), fields(p.response), Boolean(client.far));
        if (engine.runtime(p.id).guestOf !== undefined) engine.lending.guestAnswered(engine.runtime(p.id).guestOf!);
        return null;
    },
    async "session.setModel"(engine, client, p) {
        const rt = engine.runtime(p.id);
        const persist = optBool(p.persist, "persist") !== false;
        if (rt.compactingWhileIdle) await rt.yieldIdleCompaction();
        // As in the terminal: the turn in progress keeps its model (Claude Code and Codex can't take over half way).
        if (rt.busy) throw new RpcError("Switch models once this response is done, or interrupt it first.", "busy");
        if (!(await rt.models.switchModel(str(p.ref, "ref"), { persist }))) throw new RpcError(`Couldn't switch to ${p.ref}`);
        return null;
    },
    async "session.setMode"(engine, client, p) {
        if (engine.handoff.implementing.has(str(p.id, "id"))) throw new RpcError("This plan is being taken to a worktree. Wait for that to finish before changing its mode.", "busy");
        if (!oneOf(p.mode, PERMISSION_MODES)) throw new RpcError("Unknown mode");
        if (!engine.runtime(p.id).setMode(p.mode)) throw new RpcError("Bypass mode is off. Start the GUI with --dangerously-skip-permissions or set permissions.allowBypass in your user settings.");
        return null;
    },
    async "session.draft"(engine, client, p) {
        if (typeof p.present !== "boolean") throw new RpcError("present must be a boolean");
        engine.runtimes.get(str(p.id, "id"))?.setDrafting(p.dialog === true ? dialogOf(client) : client, p.present);
        // A box has text: a refused prompt kept for it is the window's now (its composer keeps it), not sent again.
        if (p.present && p.dialog !== true) engine.tasks.forgetTaskDraft(str(p.id, "id"), true);
        return null;
    },
    async "session.setFastMode"(engine, client, p) {
        if (typeof p.enabled !== "boolean") throw new RpcError("enabled must be a boolean");
        await engine.runtime(p.id).ready.catch(() => undefined);
        await engine.runtime(p.id).yieldIdleCompaction();
        engine.runtime(p.id).setFastMode(p.enabled);
        return null;
    },
    async "session.setEffort"(engine, client, p) {
        if (!isEffort(p.effort)) throw new RpcError("Unknown effort level");
        engine.runtime(p.id).setEffort(p.effort);
        return null;
    },
    async "session.compact"(engine, client, p) {
        await engine.runtime(p.id).compact(optStr(p.instructions));
        return null;
    },
    async "session.schedule"(engine, client, p) {
        const action = p.action;
        if (action !== "pause" && action !== "resume" && action !== "run" && action !== "delete") throw new RpcError("action must be pause, resume, run or delete", "invalid");
        return { found: engine.runtime(p.id).scheduleAction(text(p.scheduleId, "scheduleId", 40), action) };
    },
    async "session.resumeAfterLimit"(engine, client, p) {
        engine.runtime(p.id).resumeAfterLimit();
        return null;
    },
    async "session.dequeue"(engine, client, p) {
        const q = engine.runtime(p.id).sending.dequeue(num(p.queueId, -1));
        if (!q) return { removed: false };
        // Edited, it goes back to the window that asked (not to every one showing the session).
        return p.edit === true ? { removed: true, text: q.text, ...toWire(q.attachments) } : { removed: true };
    },
    async "session.sendQueuedNow"(engine, client, p) {
        return engine.runtime(p.id).sending.sendQueuedNow(num(p.queueId, -1));
    },
    async "session.moveQueued"(engine, client, p) {
        const to = num(p.to, -1);
        if (to < 0) throw new RpcError("to must be a position in the queue", "invalid");
        return { moved: engine.runtime(p.id).sending.moveQueued(num(p.queueId, -1), to) };
    },
    async "session.planInfo"(engine, client, p) {
        return engine.handoff.planInfo(engine.runtime(text(p.id, "id", 200), true), optText(p.toolId, "toolId", 200));
    },
    async "session.implementPlan"(engine, client, p) {
        return await engine.handoff.implementPlan(client, p);
    },
    async "session.savePlan"(engine, client, p) {
        const rt = engine.runtime(text(p.id, "id", 200));
        const plan = engine.handoff.planOf(rt, optText(p.toolId, "toolId", 200));
        const input = optText(p.path, "path", 4096) ?? defaultPlanPath({ home: cavvyHome(), cwd: rt.ws.cwd, title: planName(plan.text) });
        return { path: writePlanFile({ cwd: rt.ws.cwd, home: cavvyHome(), input, text: plan.text, replace: p.replace === true }) };
    },
    async "session.killShell"(engine, client, p) {
        await engine.runtime(p.id).killShell(str(p.shellId, "shellId"));
        return null;
    },
    async "session.stopBackground"(engine, client, p) {
        const ids = p.ids === undefined ? undefined : strings(p.ids);
        if (p.ids !== undefined && (!ids || ids.length > 500 || ids.some((x) => !x || x.length > 500))) throw new RpcError("ids must be a list of task ids", "invalid");
        return { results: await engine.runtime(p.id).stopBackground(ids, p.left === true || p.ids === undefined) };
    },
    async "session.clearBackground"(engine, client, p) {
        engine.runtime(p.id).clearBackground();
        return null;
    },
    async "session.restartCli"(engine, client, p) {
        await engine.runtime(p.id).restartCli();
        return null;
    },
    async "session.askSignIn"(engine, client, p) {
        // Only one of Cavvy's own: a window names what, never a command.
        const target = str(p.target, "target");
        if (!findRecipe(target, signInRecipes(engine.runtime(p.id).settings().signIns))) throw new RpcError("Cavvy has no sign-in for that.", "invalid");
        return await engine.runtime(p.id).askSignIn({ targets: [{ target }] });
    },
    async "session.signIn"(engine, client, p) {
        engine.runtime(p.id).reopenSignIn(str(p.watchId, "watchId"), Boolean(client.far));
        return null;
    },
    async "session.stopWatch"(engine, client, p) {
        engine.runtime(p.id).stopWatch(str(p.watchId, "watchId"));
        return null;
    },
    async "session.forgetSecret"(engine, client, p) {
        engine.runtime(p.id).forgetSecret(str(p.name, "name"));
        return null;
    },
    async "session.stopAgent"(engine, client, p) {
        const agentId = optId(p.agentId, "agentId");
        try {
            return { stopped: engine.runtime(p.id).runs.stop(agentId) };
        } catch (e) {
            throw new RpcError((e as Error).message);
        }
    },
    async "session.setAccount"(engine, client, p) {
        await engine.runtime(p.id).yieldIdleCompaction();
        await engine.runtime(p.id).models.setAccount(str(p.provider, "provider"), str(p.accountId, "accountId"));
        return null;
    },
} satisfies HandlersFor<keyof SessionTurnMethods>;
