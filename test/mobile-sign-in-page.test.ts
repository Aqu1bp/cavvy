// Which page a CLI's sign-in wants opened (mobile/core/src/sign-in-page.ts).
import { expect, test } from "bun:test";
import { signInPage } from "../mobile/core/src/sign-in-page";

test("a sign-in's page is opened once its whole link is there", () => {
    const claude = "Opening browser to sign in\u2026\r\nIf the browser didn't open, visit:\r\n";
    expect(signInPage(claude)).toBeUndefined();
    expect(signInPage(`${claude}\x1b]8;;https://claude.ai/oauth/authorize?z-s7`)).toBeUndefined();
    expect(signInPage(`${claude}\x1b]8;;https://claude.ai/oauth/authorize?z-s7aD\x07\x1b[94mhttps://claude.ai/oauth/au`)).toBe("https://claude.ai/oauth/authorize?z-s7aD");
    const codex = "Starting local login server on http://localhost:1455.\r\nIf your browser did not open, navigate to this URL to authenticate:\r\n\r\n";
    expect(signInPage(codex)).toBeUndefined();
    expect(signInPage(`${codex}https://auth.openai.com/oauth/authorize?client_id=a&redirect_uri=http%3A%2F%2Flocalhost%3A1455`)).toBeUndefined();
    expect(signInPage(`${codex}https://auth.openai.com/oauth/authorize?client_id=a\r\n`)).toBe("https://auth.openai.com/oauth/authorize?client_id=a");
});

test("a code to type on the page is read first: the user opens it", () => {
    expect(signInPage("! First copy your one-time code: AB12-CD34\r\nOpen https://github.com/login/device in your browser\r\n")).toBeNull();
});
