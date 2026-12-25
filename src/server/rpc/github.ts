// The Pull requests and Issues screens: GitHub, as the person signed in to gh, in a folder's repository.
import type { GithubMethods } from "../protocol";
import { actOnGithub, createIssue } from "../../github/act";
import { github as openGithub, type Github } from "../../github/api";
import { listGithub, OPEN, readCheckLog, readChoices, readFiles, readIssue, readPull } from "../../github/read";
import { dropKept, githubViews, keepList, keptList, saveGithubView } from "../../github/store";
import { RpcError } from "../../util/rpc-error";
import type { Engine } from "../engine";
import { fields, isInt, optStr, str } from "./args";
import type { HandlersFor } from "./handler";

const open = (engine: Engine, p: { readonly cwd?: unknown }) => openGithub(engine.gitFolder(p.cwd), undefined, true);

function number(p: { readonly number?: unknown }): number {
    if (typeof p.number !== "number" || !Number.isSafeInteger(p.number) || p.number <= 0) throw new RpcError("number must be a pull request's or issue's", "invalid");
    return p.number;
}

const kind = (p: { readonly kind?: unknown }) => (p.kind === "issue" ? "issue" : "pr");

/** What's on screen can be another repository's: the folder's branch, and with it its remote, changed since. */
function sameRepo(gh: Github, p: { readonly repo?: unknown }) {
    if (p.repo !== undefined && str(p.repo, "repo").toLowerCase() !== gh.repo.toLowerCase()) throw new RpcError(`This folder's repository is ${gh.repo} now. Go back to the list.`, "moved");
}

export const github = {
    async "github.list"(engine, _client, p) {
        const gh = await open(engine, p);
        const query = typeof p.query === "string" ? p.query.slice(0, 500) : "";
        const list = await listGithub(gh, kind(p), query, optStr(p.after));
        if (query.trim() === OPEN && !p.after) keepList(gh.repo, kind(p), list);
        return list;
    },
    async "github.kept"(engine, _client, p) {
        return { list: keptList((await open(engine, p)).repo, kind(p)) };
    },
    async "github.pull"(engine, _client, p) {
        return await readPull(await open(engine, p), number(p));
    },
    async "github.files"(engine, _client, p) {
        return await readFiles(await open(engine, p), number(p), isInt(p.count) ? p.count : 0);
    },
    async "github.issue"(engine, _client, p) {
        return await readIssue(await open(engine, p), number(p));
    },
    async "github.choices"(engine, _client, p) {
        return await readChoices(await open(engine, p));
    },
    async "github.checkLog"(engine, _client, p) {
        return { text: await readCheckLog(await open(engine, p), str(p.job, "job")) };
    },
    async "github.act"(engine, _client, p) {
        const gh = await open(engine, p);
        sameRepo(gh, p);
        const action = fields(p.action);
        if (!action) throw new RpcError("action is missing", "invalid");
        const done = await actOnGithub(gh, number(p), action);
        if (done.merged || (action.do === "state" && !action.open)) dropKept(gh.repo, number(p));
        return done;
    },
    async "github.createIssue"(engine, _client, p) {
        const gh = await open(engine, p);
        sameRepo(gh, p);
        return await createIssue(gh, p);
    },
    async "github.guide"(engine, _client, p) {
        const gh = await open(engine, p);
        sameRepo(gh, p);
        return await engine.guides.get(gh, number(p), p.write === true);
    },
    async "github.views"(engine, _client, p) {
        const gh = await open(engine, p);
        if (p.save === undefined) return githubViews(gh.repo);
        const save = fields(p.save);
        if (!save) throw new RpcError("save must be a view", "invalid");
        return saveGithubView(gh.repo, save);
    },
} satisfies HandlersFor<keyof GithubMethods>;
