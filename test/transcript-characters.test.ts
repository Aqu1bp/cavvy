import { expect, test } from "bun:test";
import { decodeHTML } from "entities";
import { createFindText } from "../src/transcript/find-text";
import { markdown } from "../mobile/core/src/md";
import { decodeHTML as onPhone } from "../mobile/core/src/entity-decoder";
import { inline } from "../src/ui/markdown";
import { stripAnsi } from "../src/ui/ansi";

const browser = createFindText(decodeHTML);
const phone = createFindText(onPhone);

test("the terminal and phone show the characters Find counts, decoding prose once and code never", () => {
    for (const [input, text] of [
        ["™ &trade; **&copy;!**", "™ ™ ©!"],
        ["&#169; &#x1F431; &nbsp;ok", "© 🐱 \u00a0ok"],
        ["&amp;amp; &lt;p&gt;", "&amp; <p>"],
        ["\\&copy; &amp; &lt;", "&copy; & <"],
        ["\\&amp; &amp;copy; &#38;copy;", "&amp; &copy; &copy;"],
        ["&mystery; &copy without semicolon", "&mystery; &copy without semicolon"],
        ["&NotEqualTilde; &#x110000;", "≂\u0338 �"],
        ["<div>&amp;</div>", "<div>&amp;</div>"],
        ["<b>&copy;</b>", "<b>©</b>"],
        ["`&amp; &copy; &lt;`", "&amp; &copy; &lt;"],
        ["`\\&amp;` &amp;", "\\&amp; &"],
    ] as const) {
        const expected = { input, text };
        expect({ input, text: browser.plain(input).trimEnd() }).toEqual(expected);
        expect({ input, text: phone.plain(input).trimEnd() }).toEqual(expected);
        const rows = markdown(input);
        expect({ input, text: rows.flatMap((row) => row.k === "p" ? row.r.map((r) => r.t) : []).join("") }).toEqual(expected);
        expect({ input, text: stripAnsi(inline(input, false)) }).toEqual(expected);
    }
});

test("references in prose cannot create terminal control characters, styles or link targets", () => {
    const literal = "&#x1b;[31m &#13; &NewLine; &Tab; &#127; &#x9b;";
    expect(inline(literal, false)).toBe(literal);
    expect(inline("&#42;&#42;stars&#42;&#42;", false)).toBe("**stars**");
    expect(stripAnsi(inline("[&copy;](https://example.com/?a=1&amp;b=2)", false))).toBe("© (https://example.com/?a=1&amp;b=2)");
    expect(stripAnsi(inline("<https://example.com/?a=1&amp;b=2>", false))).toBe("https://example.com/?a=1&amp;b=2");
});
