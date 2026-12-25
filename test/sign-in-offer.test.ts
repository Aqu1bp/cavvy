// A turn that ended with something not signed in: when the agent is told to carry on once it is (the app and the terminal).
import { expect, test } from "bun:test";
import { SignInOffer } from "../src/agent/sign-in-offer";

const stopped = { signedOutStop: { target: "gh", account: "", advice: "Run gh auth login" }, signIns: {} };
const fine = { signIns: {} };

function offers(answer: "signed-in" | "later" | "cannot") {
    const told: string[] = [];
    const said: string[] = [];
    let then: ((signedIn: boolean) => void) | undefined;
    let how: { unlessListed?: boolean } | undefined;
    const offer = new SignInOffer({
        ask: async (_req, t, h) => ((then = t), (how = h), answer),
        own: () => undefined,
        wakes: () => ({ push: (w) => void told.push(w.text) }),
        notice: (m) => void said.push(m),
        closed: () => false,
    });
    return { offer, told, said, later: () => then!(true), how: () => how };
}

test("signed in after a turn stopped for it: the agent carries on", async () => {
    const o = offers("later");
    o.offer.turnEnded("error", stopped, "user");
    await Bun.sleep(0);
    expect(o.told).toEqual([]);
    // A wake's or a schedule's turn, or one that failed, isn't the user going on by themselves.
    o.offer.turnEnded("done", fine, "wake");
    o.offer.turnEnded("done", fine, "schedule");
    o.offer.turnEnded("error", fine, "user");
    o.later();
    expect(o.told).toHaveLength(1);
});

test("not when a turn has worked since", async () => {
    const o = offers("later");
    o.offer.turnEnded("error", stopped, "user");
    o.offer.turnEnded("done", fine, "user");
    o.later();
    expect(o.told).toEqual([]);
});

test("a schedule's turn that stopped, run again since: nothing to carry on with; a wake's isn't that", async () => {
    const o = offers("later");
    o.offer.turnEnded("error", stopped, "schedule");
    o.offer.turnEnded("done", fine, "wake");
    o.later();
    expect(o.told).toHaveLength(1);
    o.offer.turnEnded("done", fine, "schedule");
    o.later();
    expect(o.told).toHaveLength(1);
});

test("a command said it, and the agent didn't ask: asked, unless put off before", async () => {
    const o = offers("signed-in");
    o.offer.turnEnded("done", { signIns: { unasked: { target: "gh" } } }, "user");
    await Bun.sleep(0);
    expect(o.how()).toEqual({ unlessListed: true });
    expect(o.told).toHaveLength(1);
});

test("nothing to show: the way to do it by hand is said", async () => {
    const o = offers("cannot");
    o.offer.turnEnded("error", stopped, "user");
    await Bun.sleep(0);
    expect(o.said).toEqual(["Run gh auth login"]);
});
