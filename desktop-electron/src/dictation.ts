import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

interface Transcript { raw: string; text: string }

/** One private process for the desktop window. Audio never goes through a project server. */
export function dictation(resources: string, data: string) {
    const cwd = join(data, "dictation-v1");
    const python = join(cwd, "env/bin/python");
    const script = join(resources, "worker.py");
    const ready = join(cwd, "installed");
    const env = {
        HOME: homedir(), PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
        HF_HOME: join(cwd, "models"), HF_HUB_DISABLE_TELEMETRY: "1", HF_HUB_DISABLE_XET: "1",
        TOKENIZERS_PARALLELISM: "false", PYTORCH_ENABLE_MPS_FALLBACK: "1",
    };
    let worker: ChildProcessWithoutNullStreams | undefined;
    let installer: ReturnType<typeof spawn> | undefined;
    let installing: Promise<boolean> | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let pending: { resolve: (result: Transcript) => void; reject: (error: Error) => void } | undefined;
    const installed = () => existsSync(python) && existsSync(ready);
    const stop = () => {
        clearTimeout(idle);
        worker?.kill();
        worker = undefined;
        pending?.reject(new Error("Dictation stopped"));
        pending = undefined;
    };
    function run(tool: string, args: string[]) {
        return new Promise<void>((resolve, reject) => {
            const child = installer = spawn(tool, args, { cwd, env, stdio: "ignore", timeout: 20 * 60_000 });
            child.once("error", reject);
            child.once("close", code => code === 0 ? resolve() : reject(new Error("Setup failed")));
        });
    }
    async function setup() {
        if (installed()) return true;
        const uv = ["/opt/homebrew/bin/uv", "/usr/local/bin/uv", join(homedir(), ".local/bin/uv")].find(path => existsSync(path));
        if (!uv) return false;
        mkdirSync(cwd, { recursive: true });
        try {
            if (!existsSync(python)) await run(uv, ["--no-config", "venv", "--python", "3.12", "env"]);
            await run(uv, ["--no-config", "pip", "install", "--python", python, "torch==2.8.0", "transformers==4.57.3", "peft==0.18.0", "sherpa-onnx==1.13.8", "huggingface_hub>=0.34,<1"]);
            await run(python, ["-I", "-B", script, "--install"]);
            writeFileSync(ready, "");
            return true;
        } finally {
            installer = undefined;
        }
    }
    function install() {
        // A hidden setup may still be running when a second composer asks for it.
        return installing ??= setup().finally(() => { installing = undefined; });
    }
    function warm() {
        if (!installed() || pending) return false;
        clearTimeout(idle);
        idle = setTimeout(stop, 180_000);
        if (worker) return true;
        const child = worker = spawn(python, ["-I", "-B", script], { cwd, env });
        const failed = () => { if (worker === child) stop(); };
        child.on("error", failed);
        child.stdin.on("error", failed);
        child.on("exit", failed);
        child.stderr.resume();
        createInterface({ input: child.stdout }).on("line", line => {
            if (worker !== child || !pending) return;
            try {
                const result = JSON.parse(line);
                if (typeof result.raw !== "string" || typeof result.text !== "string") return failed();
                pending.resolve({ raw: result.raw, text: result.text });
                pending = undefined;
                clearTimeout(idle);
                idle = setTimeout(stop, 90_000);
            } catch { failed(); }
        });
        return true;
    }
    function transcribe(bytes: Uint8Array) {
        if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length % 2 || bytes.length > 120 * 32000 || !warm() || !worker)
            throw new Error("Invalid recording or unavailable worker");
        const header = Buffer.alloc(4);
        header.writeUInt32LE(bytes.length);
        const result = new Promise<Transcript>((resolve, reject) => { pending = { resolve, reject }; });
        worker.stdin.write(header);
        worker.stdin.write(bytes);
        return result;
    }
    return { installed, install, warm, stop, transcribe, dispose() { installer?.kill(); stop(); } };
}
