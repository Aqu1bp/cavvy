// The commit dialog and phone page own their fields and focus. The file selection,
// drafts and the exact HEAD the person saw belong to both.
import { batch, createSignal } from "solid-js";
import type { GitBranchNameInfo, GitChangesInfo, GitCommitHead, GitCommitMessageInfo, GitFileDiff } from "@shared/protocol";

export type CommitRequest = { id: string; paths?: string[]; snapshot?: GitChangesInfo; error?: string };
type File = Pick<GitFileDiff, "path" | "pathToken" | "kind">;
export const commitKey = (f: File) => f.pathToken ?? f.path;
export const canCommit = (f: File) => f.kind !== "folder" && f.kind !== "repo";

interface Actions {
    read(id: string): Promise<GitChangesInfo>;
    blocked(id: string): string | undefined;
    topic(id: string): string;
    generate(id: string, paths: string[], tokens: string[]): Promise<GitCommitMessageInfo>;
    suggest(id: string, text: string): Promise<GitBranchNameInfo>;
    reportError(e: unknown): void;
    commit(id: string, paths: string[], message: string, head: GitCommitHead, tokens: string[], branch?: string): Promise<unknown>;
}

const reason = (e: unknown) => e instanceof Error ? e.message : String(e);
const short = (e: unknown) => reason(e).split("\n")[0]!.slice(0, 200);

export function createCommitForm(actions: Actions) {
    const [request, setRequest] = createSignal<CommitRequest>();
    const [view, setView] = createSignal<GitChangesInfo>();
    const [files, setFiles] = createSignal<GitFileDiff[]>([]);
    const [picked, setPicked] = createSignal<ReadonlySet<string>>(new Set());
    const [message, setMessage] = createSignal("");
    const [model, setModel] = createSignal<string>();
    const [before, setBefore] = createSignal<string>();
    const [error, setError] = createSignal<string>();
    const [genError, setGenError] = createSignal<string>();
    const [loading, setLoading] = createSignal(false);
    const [generating, setGenerating] = createSignal(false);
    const [committing, setCommitting] = createSignal(false);
    const [toNew, setToNew] = createSignal(false);
    const [newName, setNewName] = createSignal("");
    const [naming, setNaming] = createSignal(false);
    const [nameNote, setNameNote] = createSignal<{ model?: string; error?: string }>();
    let revision = 0, suggestion = 0;

    const open = async (next?: CommitRequest) => {
        // Even reopening the same session gets a new lifetime.
        const req = next && { ...next };
        batch(() => {
            setRequest(req);
            setView(undefined);
            setFiles([]);
            setPicked(new Set<string>());
            setCommitting(false);
            edit("");
            setError(req?.error);
            setGenerating(false);
            setToNew(false);
            editName("");
            setLoading(!!req && !req.error);
        });
        if (!req || req.error) return;
        try {
            const result = req.snapshot ?? await actions.read(req.id);
            if (request() !== req) return;
            const allowed = req.paths && new Set(req.paths);
            const list = result.files.filter((f) => canCommit(f) && (!allowed || allowed.has(commitKey(f))));
            batch(() => {
                setView(result);
                setFiles(list);
                setPicked(new Set(list.map(commitKey)));
                if (!result.repo) setError(result.reason ?? "This folder is not a Git repository.");
                setLoading(false);
            });
        } catch (e) {
            if (request() === req) batch(() => { setError(reason(e)); setLoading(false); });
        }
    };
    const blocked = () => request() && actions.blocked(request()!.id);
    const ready = () => !loading() && !!view()?.repo && picked().size > 0 && !blocked();
    const warning = () => {
        const v = view();
        if (!v?.repo) return;
        const branch = v.head?.branch;
        if (!branch) return "This commit won't be on a branch.";
        const main = v.defaultBase?.replace(/^origin\//, "");
        if (main ? branch === main : branch === "main" || branch === "master") return "This is the default branch.";
    };
    const branching = () => !!warning() && toNew();
    const subject = () => message().split("\n")[0]!.trim();
    const canSubmit = () => ready() && !!message().trim() && !committing() && !generating() && !naming() && (!branching() || !!newName().trim());

    function choose(key: string, on = !picked().has(key)) {
        if (committing() || on === picked().has(key) || !files().some((f) => commitKey(f) === key)) return;
        revision++;
        const next = new Set(picked());
        if (on) next.add(key);
        else next.delete(key);
        setPicked(next);
    }
    function chosen() {
        const paths: string[] = [], tokens: string[] = [];
        for (const f of files()) {
            if (!picked().has(commitKey(f))) continue;
            if (f.pathToken) tokens.push(f.pathToken);
            else paths.push(f.path);
        }
        return { paths, tokens };
    }
    function edit(text: string) {
        if (committing()) return;
        revision++;
        batch(() => {
            setMessage(text);
            setBefore(undefined);
            setModel(undefined);
            setGenError(undefined);
        });
    }
    function undo() {
        if (!generating() && !committing() && before() !== undefined) edit(before()!);
    }
    async function generate() {
        const req = request();
        if (!req || !ready() || generating() || committing()) return;
        const version = revision;
        batch(() => { setGenerating(true); setGenError(undefined); });
        try {
            const { paths, tokens } = chosen();
            const result = await actions.generate(req.id, paths, tokens);
            if (request() !== req) return;
            if (version !== revision) {
                setGenError("Changed while generating. Generate again.");
                return;
            }
            batch(() => {
                // Generating twice still undoes to the last handwritten message.
                if (!model() && message().trim() && message() !== result.message) setBefore(message());
                setMessage(result.message);
                setModel(result.model);
            });
        } catch (e) {
            if (request() === req) setGenError(short(e));
        } finally {
            if (request() === req) setGenerating(false);
        }
    }
    function editName(name: string) {
        if (committing()) return;
        suggestion++;
        batch(() => { setNaming(false); setNameNote(undefined); setNewName(name); });
    }
    async function suggestName() {
        const req = request();
        if (!req || !branching() || committing() || naming()) return;
        const text = subject() || actions.topic(req.id);
        if (!text.trim()) return void setNameNote({ error: "Write a commit message first." });
        const version = ++suggestion;
        batch(() => { setNaming(true); setNameNote(undefined); });
        try {
            const result = await actions.suggest(req.id, text);
            if (version !== suggestion) return;
            batch(() => { setNewName(result.branch); setNameNote({ model: result.model }); });
        } catch (e) {
            if (version === suggestion) setNameNote({ error: short(e) });
        } finally {
            if (version === suggestion) setNaming(false);
        }
    }
    function branch(on: boolean) {
        if (committing()) return;
        setToNew(on);
        if (!on) editName(newName());
        else if (!newName()) return suggestName();
    }
    async function commit() {
        const req = request();
        if (!req || !canSubmit()) return false;
        batch(() => { setCommitting(true); setError(undefined); setGenError(undefined); });
        try {
            const head = view()?.head;
            const expected = head?.branchToken ? { branchToken: head.branchToken, detached: false }
                : head?.branch ? { branch: head.branch, detached: false } : { sha: head?.sha, detached: true };
            const { paths, tokens } = chosen();
            await actions.commit(req.id, paths, message(), expected, tokens, branching() ? newName().trim() : undefined);
            return request() === req;
        } catch (e) {
            if (request() === req) setError(reason(e));
            else actions.reportError(e);
            return false;
        } finally {
            if (request() === req) setCommitting(false);
        }
    }
    return { open, view, files, picked, choose, message, edit, subject, model, before, undo, error, genError, loading,
        generating, generate, committing, commit, canSubmit, ready, blocked, warning, toNew, branch, branching,
        newName, editName, naming, nameNote, suggestName };
}
