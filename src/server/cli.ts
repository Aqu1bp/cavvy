// `cavvy gui` and `cavvy serve`.
//
//   cavvy gui                      start the server and open the GUI in your browser
//   cavvy serve [--port n]         just the server (prints a link to open)
//   cavvy serve --handshake        for the desktop app: prints one JSON line with the
//                                    port and token on stdout, and exits when a line
//                                    arrives on stdin or it closes

import { dirname, join, resolve } from "path";
import { existsSync } from "fs";
import { APP_NAME, APP_VERSION, paths } from "../config/paths";
import { childEnv } from "../util/env";
import { redact } from "../util/redact";
import { startServer } from "./server";
import { onConfigWarning } from "../config/settings";
import { adoptLoginPath } from "./login-env";
import { setQuitForUpdate, updateQuitCancelled } from "./app-update";
import { keepRejections, processProblems } from "./problems";
import { toldBuild } from "../servers/build";

export interface ServeCliEnv {
    fallbackModel?: string;
    notes: string[];
}

function die(msg: string): never {
    process.stderr.write(`${APP_NAME}: ${msg}\n`);
    process.exit(1);
}

export const SERVE_HELP = `Usage:
  ${APP_NAME} gui [options]       start the GUI server and open it in your browser
  ${APP_NAME} serve [options]     start the GUI server only

Options:
  --port <n>                      port to listen on (default: a free one)
  --host <addr>                   address to listen on (default 127.0.0.1; anything else exposes
                                  a server that runs commands as you, so only behind your own auth)
  --no-open / --open              don't / do open a browser
  --handshake                     print {"port","token"} as one JSON line; exit on a line on stdin or when it closes
  --login-env                     take PATH from your login shell (for apps started outside a terminal)
  --dangerously-skip-permissions  allow bypass mode in the GUI
  --dev-origin <url>              also accept connections from this origin (a Vite dev server)`;

/** The built GUI: beside a compiled program, or in the checkout this runs from. */
export function defaultStatic(): string | undefined {
    const candidates = [process.env.CAVVY_GUI_DIST, join(resolve(import.meta.dir, "..", ".."), "gui", "dist"), join(dirname(process.execPath), "gui")].filter((d): d is string => Boolean(d));
    return candidates.find((d) => existsSync(join(d, "index.html")));
}

function openBrowser(url: string) {
    const argv = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
    try {
        Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", stdin: "ignore", env: childEnv() });
    } catch {
        process.stderr.write(`Couldn't open a browser. Open this link: ${url}\n`);
    }
}

export async function serveCommand(sub: "gui" | "serve", args: string[], env: ServeCliEnv): Promise<void> {
    let port: number | undefined;
    let host: string | undefined;
    let open = sub === "gui";
    let handshake = false;
    let loginEnv = false;
    let allowBypass = false;
    const token = process.env.CAVVY_GUI_TOKEN || undefined;
    // Not for the commands the GUI runs: one could connect with it and answer its own permission prompts.
    delete process.env.CAVVY_GUI_TOKEN;
    if (token && token.length < 16) die("CAVVY_GUI_TOKEN must be at least 16 characters: anyone who can reach the port and guess it can run commands as you");
    const origins: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        const value = () => args[++i] ?? die(`${a} needs a value`);
        if (a === "--port") {
            port = Number(value());
            if (!Number.isInteger(port) || port < 0 || port > 65535) die("--port must be a port number");
        } else if (a === "--host") host = value();
        else if (a === "--open") open = true;
        else if (a === "--no-open") open = false;
        else if (a === "--handshake") {
            handshake = true;
            open = false;
        } else if (a === "--login-env") loginEnv = true;
        else if (a === "--dangerously-skip-permissions") allowBypass = true;
        else if (a === "--dev-origin") origins.push(value());
        else if (a === "-h" || a === "--help") {
            process.stdout.write(SERVE_HELP + "\n");
            process.exit(0);
        } else die(`unknown option ${a} (see ${APP_NAME} ${sub} --help)`);
    }
    if (host && !["127.0.0.1", "localhost", "::1"].includes(host)) process.stderr.write(`warning: listening on ${host}: anyone who can reach it and has the token can run commands as you.\n`);

    const log = (msg: string) => process.stderr.write(`[${APP_NAME} ${sub}] ${redact(msg)}\n`);
    // Nobody reads stderr when the desktop app started this: what goes wrong is kept (`cavvy problems`).
    const problems = processProblems("server");
    if (loginEnv) await adoptLoginPath(paths.loginPath());
    // Broken settings files show up in the GUI, not just on a terminal nobody may be watching: also those it reads as it starts.
    const early: string[] = [];
    let show: (message: string) => void = (message) => early.push(message);
    onConfigWarning((message) => {
        log(`warning: ${message}`);
        show(redact(message));
    });
    const srv = await startServer({ host, port, token, origins, allowBypass, staticDir: defaultStatic(), startCwd: process.cwd(), fallbackModel: env.fallbackModel, log, problem: (p) => problems.record(p), phones: true });
    // Only the isolated demo on this test branch. Lose the phone streams at a known moment.
    if (process.env.CAVVY_SIMULATOR_SMOKE === "1" && process.env.CAVVY_HOME) {
        const marker = process.env.CAVVY_HOME + "/../drop";
        const fs = await import("node:fs");
        setInterval(() => {
            if (!fs.existsSync(marker)) return;
            fs.unlinkSync(marker);
            let n = 0;
            for (const id of srv.machines().keys()) n += srv.dropMachine(id);
            fs.writeFileSync(marker + "ped", String(n));
        }, 100).unref();
    }
    for (const n of env.notes) log(`note: ${n}`);
    show = (message) => srv.engine.configWarning(message);
    early.forEach(show);

    let stopping = false;
    const shutdown = async (code = 0) => {
        if (stopping) return;
        stopping = true;
        const timer = setTimeout(() => process.exit(code), 8000);
        await srv.stop().catch(() => undefined);
        clearTimeout(timer);
        process.exit(code);
    };
    process.on("SIGINT", () => void shutdown(0));
    process.on("SIGTERM", () => void shutdown(0));
    process.on("SIGHUP", () => void shutdown(0));
    keepRejections(problems, log);

    if (handshake) {
        // `build`: what the app says its own problems happened in (desktop-electron/src/problems.ts).
        process.stdout.write(JSON.stringify({ type: "ready", port: srv.port, token: srv.token, version: APP_VERSION, build: toldBuild() }) + "\n");
        // A downloaded app's update asks the desktop app to quit (one line, {"type":"quit-for-update"}): if the quit
        // is cancelled, it says so with a line "restart-cancelled" (app-update.ts).
        setQuitForUpdate(() => process.stdout.write(JSON.stringify({ type: "quit-for-update" }) + "\n"));
        // The desktop app holds our stdin: it writes a line when it quits (and
        // waits for us to close the sessions), and if it's gone, so are we.
        void (async () => {
            const reader = Bun.stdin.stream().getReader();
            let pending = "";
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    pending += new TextDecoder().decode(value);
                    let i: number;
                    let quit = false;
                    while ((i = pending.indexOf("\n")) >= 0) {
                        const line = pending.slice(0, i).trim();
                        pending = pending.slice(i + 1);
                        if (line === "restart-cancelled") updateQuitCancelled();
                        else quit = true;
                    }
                    if (quit) break;
                }
            } catch {
                // closed
            }
            await shutdown(0);
        })();
        return;
    }
    const link = srv.loginUrl();
    process.stderr.write(`\n  ${APP_NAME} GUI is running at ${srv.url}\n  Open (one-time link): ${link}\n  Press Ctrl+C to stop.\n\n`);
    if (open) openBrowser(link);
}
