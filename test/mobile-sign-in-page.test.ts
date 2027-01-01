// Which page a CLI's sign-in wants opened (mobile/core/src/sign-in-page.ts).
import { expect, test } from "bun:test";
import { cardPage, signInPage } from "../mobile/core/src/sign-in-page";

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
    // As Codex 0.177 prints it: the code comes after the link.
    expect(signInPage("Follow these steps to sign in with ChatGPT using device code authorization:\r\n\r\n1. Open this link in your browser and sign in to your account\r\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\r\n")).toBeNull();
    expect(signInPage("Enter AB12-CD34 at https://example.com/device\r\n")).toBeNull();
    expect(signInPage("Code: 123456\r\nVisit https://example.com/device\r\n")).toBeNull();
    expect(signInPage("Claude Code\r\nVisit https://claude.ai/oauth/authorize?z-s7 \r\n")).toBe("https://claude.ai/oauth/authorize?z-s7");
    // As Grok prints it: its link has the code in it already.
    expect(signInPage("To sign in, open this URL in your browser:\r\n\r\n  https://accounts.x.ai/oauth2/device?user_code=AB12-CD34\r\n\r\nConfirm this code in your browser:")).toBe("https://accounts.x.ai/oauth2/device?user_code=AB12-CD34");
});

test("a card's page opens for the press that started it", () => {
    const url = "https://signin.example.com/a";
    // Try again was pressed: the card still says what went wrong, with the last page's address.
    expect(cardPage({ step: "paste", ended: true, url }, false)).toBeUndefined();
    expect(cardPage({ step: "browser", busy: true }, true)).toBeUndefined();
    expect(cardPage({ step: "paste", url }, true)).toBe(url);
    expect(cardPage({ step: "browser", open: true, url }, true)).toBe(url);
    // The machine opened it itself, a code is copied first, or it failed.
    expect(cardPage({ step: "browser", url }, true)).toBeNull();
    expect(cardPage({ step: "code", url }, true)).toBeNull();
    expect(cardPage({ step: "browser", ended: true, url }, true)).toBeNull();
});
