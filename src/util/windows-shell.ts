import { dlopen } from "bun:ffi";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "fs";
import { dirname, isAbsolute, join } from "path";

export const NEED_GIT_BASH = "Install Git for Windows to run shell commands.";

// Git's bin/bash.exe sets up its Unix tools on PATH. A bare bash.exe can
// instead be Windows' WSL launcher, with a different filesystem and home.
export function gitBash(): string | undefined {
    const git = Bun.which("git.exe", { PATH: process.env.PATH });
    const roots = [
        git && join(dirname(git), ".."),
        git && join(dirname(git), "../.."),
        process.env.ProgramFiles && join(process.env.ProgramFiles, "Git"),
        process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs", "Git"),
    ];
    for (const root of roots) {
        if (!root || !isAbsolute(root)) continue;
        const bash = join(root, "bin", "bash.exe");
        if (existsSync(bash) && existsSync(join(root, "usr", "bin", "bash.exe"))) return bash;
    }
    return undefined;
}

function kernel() {
    return dlopen("kernel32.dll", {
        CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
        SetInformationJobObject: { args: ["ptr", "u32", "ptr", "u32"], returns: "i32" },
        OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
        AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
        CloseHandle: { args: ["ptr"], returns: "i32" },
    });
}

let api: ReturnType<typeof kernel> | undefined;
const jobs = new WeakMap<ChildProcess, () => void>();

// Prepare before spawn so that loading the library doesn't give Bash time to
// start children outside the job. Closing the last handle stops the whole job,
// including on a Cavvy crash. Never look up a PID again to stop an old shell.
export function spawnWindowsShell(start: () => ChildProcess): ChildProcess {
    const k = (api ??= kernel()).symbols;
    const job = k.CreateJobObjectW(null, null);
    if (!job) throw new Error("Windows couldn't create a job for the shell.");
    let child: ChildProcess | undefined;
    try {
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows. LimitFlags
        // follows two LARGE_INTEGERs in BasicLimitInformation.
        const limits = new Uint32Array(144 / 4);
        limits[4] = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!k.SetInformationJobObject(job, 9, limits, limits.byteLength)) throw new Error("Windows couldn't set the shell's job limits.");
        child = start();
        if (child.pid === undefined) return child; // the caller gets the spawn error
        const processHandle = k.OpenProcess(0x101, 0, child.pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
        try {
            if (!processHandle || !k.AssignProcessToJobObject(job, processHandle)) {
                child.kill();
                throw new Error("Windows couldn't track the shell's processes.");
            }
        } finally {
            if (processHandle) k.CloseHandle(processHandle);
        }
        jobs.set(child, () => k.CloseHandle(job));
        child.once("close", () => closeWindowsJob(child!));
        return child;
    } finally {
        if (!child || !jobs.has(child)) k.CloseHandle(job);
    }
}

export function closeWindowsJob(child: ChildProcess): boolean {
    const close = jobs.get(child);
    if (!close) return false;
    jobs.delete(child);
    close();
    return true;
}
