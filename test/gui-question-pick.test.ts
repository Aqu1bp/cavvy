import { expect, test } from "bun:test";
import { questionAnswers } from "../src/agent/question";
import type { QuestionInteraction } from "../src/server/protocol";
import { answerText, composerFileProblem, feedbackField, permissionAnswer, planFeedback } from "../gui/src/lib/card-input";
import { heldPicks, holdPicks, pickOption, questionAnswer, questionField, questionHint } from "../gui/src/lib/question-pick";

test("one question, nothing picked, typed or attached: a click sends that option", () => {
    expect(pickOption("SAML", { reviewing: false, picked: [] })).toEqual({ send: ["SAML"] });
});

test("with something typed or attached, a click picks (one at a time) and a second click unpicks", () => {
    expect(pickOption("SAML", { reviewing: true, picked: [] })).toEqual({ picked: ["SAML"] });
    expect(pickOption("OIDC", { reviewing: true, picked: ["SAML"] })).toEqual({ picked: ["OIDC"] });
    expect(pickOption("SAML", { reviewing: true, picked: ["SAML"] })).toEqual({ picked: [] });
});

test("a pick still held after the attachments are removed: clicking it unpicks it, clicking another moves it, nothing is sent", () => {
    expect(pickOption("SAML", { reviewing: false, picked: ["SAML"] })).toEqual({ picked: [] });
    expect(pickOption("OIDC", { reviewing: false, picked: ["SAML"] })).toEqual({ picked: ["OIDC"] });
    // Unpicked, with nothing attached: the next click is the answer again.
    expect(pickOption("OIDC", { reviewing: false, picked: [] })).toEqual({ send: ["OIDC"] });
});

test("several may be picked: a click adds or removes one, never sends", () => {
    expect(pickOption("a", { multi: true, reviewing: false, picked: [] })).toEqual({ picked: ["a"] });
    expect(pickOption("b", { multi: true, reviewing: false, picked: ["a"] })).toEqual({ picked: ["a", "b"] });
    expect(pickOption("a", { multi: true, reviewing: true, picked: ["a", "b"] })).toEqual({ picked: ["b"] });
});

test("a pick not sent yet is there again when the question comes back from behind another card", () => {
    holdPicks("s1", "q1", ["Blue"]);
    // The card in front, a question of its own: answered, or with nothing picked.
    expect(heldPicks("s1", "q2")).toEqual([]);
    holdPicks("s1", "q2", []);
    expect(heldPicks("s2", "q1")).toEqual([]);
    expect(heldPicks("s1", "q1")).toEqual(["Blue"]);
    // Taken back by its card, which holds it again when it goes.
    expect(heldPicks("s1", "q1")).toEqual([]);
});

const question: QuestionInteraction = { id: "q", kind: "question", question: "Where?", options: [{ label: "Left" }], multi: true, attach: true };

test("a question keeps picks in order, adds writing last, and distinguishes a skip from a file alone", () => {
    const picked = Object.freeze(["Right", "Left"]);
    expect(questionAnswers(picked, "Above")).toEqual(["Right", "Left", "Above"]);
    expect(questionAnswers([], "")).toEqual([""]);
    expect(questionAnswer(picked, "  Above   ")).toEqual({ kind: "question", answers: ["Right", "Left", "Above"] });
    expect(questionAnswer(picked, "  ")).toEqual({ kind: "question", answers: ["Right", "Left"] });
    const pdf = { kind: "pdf", name: "plan.pdf", size: 1, data: "AA==" } as const;
    expect(questionAnswer(undefined, "not sent", [pdf])).toStrictEqual({ kind: "question" });
    expect(questionAnswer([], "", [pdf])).toStrictEqual({ kind: "question", answers: [], files: [{ name: "plan.pdf", data: "AA==" }] });
    const textOnly = { supportsImages: false, supportsPdf: false };
    expect(composerFileProblem([pdf], textOnly, questionField(question))).toBeUndefined();
    expect(composerFileProblem([pdf], textOnly)).toContain("can't read PDFs");
});

test("only a literal form field counts spaces as an answer, even when a default is offered", () => {
    const field = questionField({ ...question, attach: false, multi: false, formText: true });
    for (const t of ["  Jade  ", "   ", "\t \n"]) {
        expect(answerText(t, field)).toBe(t);
        expect(questionAnswer([], t, [], field)).toEqual({ kind: "question", answers: [t] });
        expect(questionAnswer(undefined, t, [], field)).toStrictEqual({ kind: "question" });
        expect(answerText(t, questionField(question))).toBe(t.trim());
    }
    expect(answerText("", field)).toBe("");
    expect(questionAnswer(["Left"], "", [], field)).toEqual({ kind: "question", answers: ["Left"] });
});

test("attachments need an accepting question and images need a model that reads them", () => {
    const field = questionField(question);
    const file = { kind: "image", name: "one.png", size: 1, data: "AA==", mediaType: "image/png" } as const;
    expect(composerFileProblem([file], { supportsImages: true }, field)).toBeUndefined();
    expect(composerFileProblem([file], { supportsImages: false }, field)).toContain("can't read images");
    expect(composerFileProblem([file], undefined, questionField({ ...question, attach: false }))).toContain("can't take files");
    expect(composerFileProblem([file], undefined, feedbackField({ kind: "plan", id: "p", plan: "plan" }))).toContain("can't take files");
    expect(questionHint(question)).toBe("Pick any, or add your own below");
    expect(questionHint({ ...question, multi: false })).toBe("Pick one, or type your own below");
    expect(questionField({ ...question, options: [] }).placeholder).toBe("Type your answer…");
});

test("only a refusal carries permission feedback, and editing a plan asks for changes", () => {
    expect(permissionAnswer("yes", "wrong")).toEqual({ kind: "permission", choice: "yes", feedback: undefined });
    expect(permissionAnswer("no", "  wait ")).toEqual({ kind: "permission", choice: "no", feedback: "wait" });
    expect(planFeedback("  do less ")).toEqual({ kind: "plan", approved: false, feedback: "do less" });
});
