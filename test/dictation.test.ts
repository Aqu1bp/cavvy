import { expect, test } from "bun:test";
import { correctionHint, correctSpeech, insertSpeech, speechPatch, speechTail, vocabulary } from "../src/transcript/dictation";

test("the reviewed selection replaces only the selected text, including next to emoji", () => {
    expect(insertSpeech("🙂 red shirt.", "blue", 3, 6)).toEqual({ text: "🙂 blue shirt.", cursor: 7 });
    expect(insertSpeech("🙂go", "🌍", 2, 2)).toEqual({ text: "🙂 🌍 go", cursor: 5 });
    for (const pos of [-1, 1, 1.2, 8, Infinity]) {
        expect(insertSpeech("🙂go", "now", pos, pos).text).toBe("🙂go now");
    }
    expect(insertSpeech("keep", "   ", 0, 4)).toEqual({ text: "keep", cursor: 4 });
    const meeting = "Long note 🌏\n".repeat(500);
    expect(insertSpeech("(before)\nafter", meeting, 9, 9).text).toBe("(before)\n" + meeting + "after");
});

test("pauses, punctuation and language switches respect the edited draft", () => {
    expect(speechTail("Hi", " ,")).toBe(",");
    expect(speechTail("Who?", "She")).toBe(" She");
    expect(speechTail("改", "变")).toBe("变");
    expect(speechTail("午後。", "次")).toBe("次");
    expect(speechTail("改", "today")).toBe(" today");
    expect(speechTail("أهلا", "،")).toBe("،");
    expect(speechTail("I edited\n", "  a line  ")).toBe("a line");
    expect(insertSpeech("“”", "Let's eat", 1, 1).text).toBe("“Let's eat”");
});

test("a device vocabulary changes complete, literal phrases once and preserves typed text", () => {
    const rules = [
        { heard: "letter", write: "word" },
        { heard: "letter press", write: "Letterpress" },
        { heard: "word", write: "World" },
        { heard: "A+B", write: "$&" },
    ];
    expect(correctSpeech("LETTER Press letter lettering a+b. Head_letter életter", rules)).toBe("Letterpress word lettering $&. Head_letter életter");
    expect(speechTail("letter", "word", rules)).toBe(" World");
    expect(correctSpeech("keep", [])).toBe("keep");
});

test("vocabulary rejects invalid entries, deduplicates and stays bounded", () => {
    const a = { heard: "  A ", write: "a" }, b = { heard: "a", write: "á" };
    expect(vocabulary([null, 3, a, b, { heard: "a", write: 1 }, { heard: "", write: "x" },
        { heard: "a", write: "same\nline" }, { heard: "x".repeat(101), write: "y" }])).toEqual([b]);
    expect(vocabulary(Array.from({ length: 256 }, (_, i) => ({ heard: String(i), write: "number" })))).toHaveLength(128);
});

test("a review joins a phrase across boundaries without touching a typed prefix", () => {
    const rules = [{ heard: "new york", write: "NY" }];
    const prefix = "New York 🙂";
    const a = speechPatch(prefix, [], { text: "New.", language: "en" }, rules)!;
    const b = speechPatch(prefix + a.add, a.recent, { text: "York", language: "en" }, rules)!;
    const before = prefix + a.add + b.add;
    const part = { text: "New York.", language: "en", replaces: 2 };
    const patch = speechPatch(before, b.recent, part, rules)!;
    expect(patch).toEqual({ erase: " New. York", add: " NY.", recent: [] });
    expect(before.slice(0, -patch.erase.length) + patch.add).toBe("New York 🙂 NY.");
    expect(speechPatch(before, [], part)).toBeUndefined(); // edited and retyped
    expect(speechPatch(before + "!", b.recent, part)).toBeUndefined();
    expect(speechPatch(before, [b.add], part)).toBeUndefined();
    for (const replaces of [0, -1, 1.5, 3, NaN, Infinity]) {
        expect(speechPatch(before, b.recent, { ...part, replaces })).toBeUndefined();
    }
    expect(speechPatch(before, b.recent, { ...part, text: "  " })).toBeUndefined();
});

test("a bounded live review changes only the latest occurrence, including across scripts", () => {
    const recent = Array<string>(32).fill("家");
    const a = speechPatch("家".repeat(32), recent, { text: "乡", language: "zh" })!;
    expect(a.recent).toHaveLength(32);
    expect(speechPatch("家".repeat(32) + "乡", a.recent, { text: "乡间", language: "zh", replaces: 2 }))
        .toEqual({ erase: "家乡", add: "乡间", recent: [] });
    expect(speechPatch("家".repeat(33), [...recent, "家"], { text: "乡", language: "zh", replaces: 33 })).toBeUndefined();
});

test("opening Vocabulary can suggest the exact local edit without learning it", () => {
    expect(correctionHint("Call Sara again.", "Call Sarah again.")).toEqual({ heard: "Sara", write: "Sarah" });
    expect(correctionHint(" On a mac book.", " On a MacBook.")).toEqual({ heard: "mac book", write: "MacBook" });
    expect(correctionHint("Sunset on O’Neal’s.", "Sunset on O’Neil’s.")).toEqual({ heard: "O’Neal’s", write: "O’Neil’s" });
    expect(correctionHint("في دبي", "في دُبي")).toEqual({ heard: "دبي", write: "دُبي" });
    expect(correctionHint("ça va", "Ça va")).toEqual({ heard: "ça", write: "Ça" });
    expect(correctionHint("Meeting at ten", "Meeting at ten!")).toBeUndefined();
    expect(correctionHint("Meet at ten", "Please meet at ten")).toBeUndefined();
    expect(correctionHint("Moonlight", "moon light")).toEqual({ heard: "Moonlight", write: "moon light" });
    expect(correctionHint("More news", "Today's urgent news")).toBeUndefined();
    expect(correctionHint("same words", "same words")).toBeUndefined();
    expect(correctionHint("My first test", "My test")).toBeUndefined();
    expect(correctionHint("24 hours", "12 hours")).toBeUndefined();
    expect(correctionHint("More news now", "Read news today")).toBeUndefined();
    expect(correctionHint("New\nYork", "NYC")).toBeUndefined();
    expect(correctionHint("Day", "x".repeat(101))).toBeUndefined();
    expect(correctionHint("a".repeat(4100), "a")).toBeUndefined();
});

test("corrections can target a complete word in continuous speech without replacing its neighbors", () => {
    for (const [phrase, heard, write] of [
        ["我们在上海开会。", "上海", "北京"],
        ["田中さんと東京で会う", "東京", "京都"],
        ["ไปกรุงเทพพรุ่งนี้", "กรุงเทพ", "เชียงใหม่"],
        ["今日はAlexです", "Alex", "Alice"],
    ] as const) {
        const rule = { heard, write };
        expect(correctSpeech(phrase, [rule])).toBe(phrase.replace(heard, write));
        expect(correctionHint(phrase, phrase.replace(heard, write))).toEqual(rule);
    }
    expect(correctSpeech("我们在上海开会。", [{ heard: "上", write: "下" }])).toBe("我们在上海开会。");
    expect(correctSpeech("今日はAlexisです", [{ heard: "Alex", write: "Alice" }])).toBe("今日はAlexisです");
    expect(correctionHint("我来上海开会", "晚上去北京吃饭")).toBeUndefined();
});

test("corrections handle combining accents without changing surrounding words", () => {
    const rule = { heard: "René", write: "Renée" };
    expect(correctSpeech("At Jose\u0301’s, Rene\u0301 arrived.", [rule])).toBe("At Jose\u0301’s, Renée arrived.");
    expect(correctSpeech("Rene\u0301", [{ heard: "Rene", write: "x" }])).toBe("Rene\u0301");
    expect(correctionHint("Rene\u0301", "René")).toBeUndefined();
    const newRule = { heard: "rene\u0301", write: "Ren" };
    expect(vocabulary([rule, newRule])).toEqual([newRule]);
    const full = Array.from({ length: 127 }, (_, i) => ({ heard: String(i), write: "number" }));
    expect(vocabulary([rule, ...full, newRule])).toEqual([newRule, ...full]);
});
