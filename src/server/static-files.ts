// The built GUI's files, served with a strict Content-Security-Policy.

import { statSync } from "fs";
import { extname, join, normalize, resolve, sep } from "path";

const TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".wasm": "application/wasm",
    ".txt": "text/plain; charset=utf-8",
    ".webmanifest": "application/manifest+json",
};

/** On everything the server answers over HTTP. */
export const securityHeaders = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
};

const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws://127.0.0.1:* ws://localhost:*",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
].join("; ");

/** The file at `pathname` in `staticDir` (none: the GUI isn't built). */
export function serveFile(staticDir: string | undefined, pathname: string): Response {
    if (!staticDir) return new Response("The GUI isn't built. Run: bun run gui:build", { status: 404, headers: securityHeaders });
    let rel: string;
    try {
        rel = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, "");
    } catch {
        return new Response("Bad path", { status: 400 });
    }
    let file = resolve(staticDir, rel);
    if (file !== staticDir && !file.startsWith(staticDir + sep)) return new Response("Not found", { status: 404 });
    let isFile = false;
    try {
        isFile = statSync(file).isFile();
    } catch {
        isFile = false;
    }
    // The GUI routes in the browser: unknown paths get the app.
    if (!isFile) file = join(staticDir, "index.html");
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    const immutable = /[/\\]assets[/\\]/.test(file);
    const headers: Record<string, string> = { ...securityHeaders, "Content-Type": type, "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache" };
    if (type.startsWith("text/html")) headers["Content-Security-Policy"] = csp;
    return new Response(Bun.file(file), { headers });
}
