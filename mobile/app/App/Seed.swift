import SwiftUI

enum Files {
    static let sso = DiffFile("src/auth/sso.ts", new: true, """
    +import type { Strategy, User } from "./types";
    +
    +export interface SamlConfig {
    +  entryPoint: string;
    +  issuer: string;
    +  cert: string;
    +}
    +
    +// Signs members in through their identity provider.
    +export class SamlProvider implements Strategy {
    +  readonly name = "saml";
    +
    +  constructor(private config: SamlConfig) {}
    +
    +  async authenticate(assertion: string) {
    +    const claims = await verify(assertion, this.config.cert);
    +    if (claims.issuer !== this.config.issuer) return null;
    +    return { id: claims.subject, email: claims.email };
    +  }
    +}
    """)
    static let index = DiffFile("src/auth/index.ts", """
     import { emailStrategy } from "./email";
    +import { SamlProvider } from "./sso";
     
     // Every sign-in strategy the app accepts, in order.
    -export const strategies = [emailStrategy];
    +export const strategies = [
    +  emailStrategy,
    +  new SamlProvider(loadSamlConfig()),
    +];
     
     export function loadSamlConfig() {
    """)
    static let org = DiffFile("src/settings/org.ts", from: 12, """
       id: string;
       name: string;
       sso?: { verified: boolean; enforced: boolean };
     }
    +
    +export function requireSso(org: Org): boolean {
    +  return org.sso?.verified === true && org.sso.enforced;
    +}
    """)
    static let limiter = DiffFile("src/http/limiter.ts", new: true, """
    +import { redis } from "../redis";
    +
    +const WINDOW = 60;
    +
    +// Counts a key's calls in the current minute.
    +export async function allow(key: string, max: number) {
    +  const slot = Math.floor(Date.now() / 1000 / WINDOW);
    +  const n = await redis.incr(`rl:${key}:${slot}`);
    +  if (n === 1) await redis.expire(`rl:${key}:${slot}`, WINDOW);
    +  return n <= max;
    +}
    """)
    static let routes = DiffFile("src/http/routes.ts", from: 41, """
     app.post("/session", async (req, res) => {
    -  const user = await signIn(req.body);
    +  if (!(await allow(req.ip, 10))) {
    +    return res.status(429).send("Too many attempts");
    +  }
    +  const user = await signIn(req.body);
       if (!user) return res.status(401).end();
    """)
    static let limTest = DiffFile("test/limiter.test.ts", new: true, """
    +import { expect, test } from "bun:test";
    +import { allow } from "../src/http/limiter";
    +
    +test("the eleventh call in a minute is refused", async () => {
    +  for (let i = 0; i < 10; i++) expect(await allow("a", 10)).toBe(true);
    +  expect(await allow("a", 10)).toBe(false);
    +});
    """)
    static let search = DiffFile("src/search/query.ts", from: 18, """
     export async function search(q: string, page = 0) {
    -  const rows = await db.product.findMany({ where: matches(q) });
    -  return rank(rows, q).slice(page * 24, (page + 1) * 24);
    +  const rows = await db.$queryRaw`
    +    select id, title, ts_rank(doc, query) as score
    +    from product, websearch_to_tsquery(${q}) query
    +    where doc @@ query
    +    order by score desc limit 24 offset ${page * 24}`;
    +  return rows;
     }
    """)
    static let search2 = DiffFile("src/search/query.ts", from: 17, """
    +const PAGE = 24;
    +
     export async function search(q: string, page = 0) {
    -  const rows = await db.product.findMany({ where: matches(q) });
    -  return rank(rows, q).slice(page * 24, (page + 1) * 24);
    +  const rows = await db.$queryRaw`
    +    select id, title, ts_rank(doc, query) as score
    +    from product, websearch_to_tsquery(${q}) query
    +    where doc @@ query
    +    order by score desc limit ${PAGE} offset ${page * PAGE}`;
    +  return rows;
     }
    """)
    static let migration = DiffFile("migrations/0042_search.sql", new: true, """
    +alter table product add column doc tsvector
    +  generated always as (to_tsvector('english', title || ' ' || body)) stored;
    +
    +create index concurrently product_doc on product using gin (doc);
    """)
}

enum Scripts {
    static let work: [Beat] = [
        .think("I need to find where this lives before I change anything, and see how it's tested.", 1.8),
        .say("I'll start with how this is wired up today."),
        .step(.init(kind: .search, arg: "app.post("), 0.9), .step(.init(kind: .read, arg: "src/http/routes.ts"), 0.9), .step(.init(kind: .read, arg: "src/redis.ts"), 0.8),
        .say("Requests go straight through `src/http/routes.ts` with nothing in front of them. I'll add a small module beside it and use it there."),
        .edit(Files.limiter), .edit(Files.routes), .edit(Files.limTest),
        .say("Now the tests."),
        .run("bun test http", why: "Run the HTTP tests", out: "bun test v1.4.4\n\n 14 pass\n 0 fail\nRan 14 tests across 3 files. [212ms]", 2.6),
        .say("It's in, and the tests pass.\n\n## What changed\n- `src/http/limiter.ts` is new: a per-minute counter in Redis\n- `src/http/routes.ts` checks it before anything else runs\n- `test/limiter.test.ts` covers the edge, where the eleventh call is refused\n\nThe limit is 10 a minute for each address. Say so if you'd like it configurable."),
    ]
    static let followUp: [Beat] = [
        .think("A small follow-up; the files are still fresh.", 1.2), .step(.init(kind: .read, arg: "src/http/limiter.ts"), 0.8), .step(.init(kind: .search, arg: "allow("), 0.8),
        .say("That only touches one place, so I'll keep it small."),
        .run("bun test", why: "Run the tests", out: " 86 pass\n 0 fail\nRan 86 tests across 19 files. [1.9s]", 2),
        .say("Done. All 86 tests pass, and nothing else needed to move."),
    ]
    static let reviewed: [Beat] = [
        .think("One comment, on the query.", 1.2), .step(.init(kind: .read, arg: "src/search/query.ts"), 0.8), .edit(Files.search2),
        .run("bun test search", why: "Run the search tests", out: " 18 pass\n 0 fail", 2), .say("The page size is now `PAGE`, used in both places. All 18 search tests pass."),
    ]
    static let planBody = "Drafts live on the phone and sync when there's a connection. Nothing changes for people who are online.\n\n## Steps\n1. Keep drafts in `src/store/drafts.ts`, written on every pause in typing\n2. Queue sends while offline, and replay them in order\n3. Show “Waiting for network” on a queued report\n4. When both sides changed, keep both and let the person pick\n\n## Risks\n- Photos make the queue large, so they upload last\n- Two devices on one draft is rare, but step 4 covers it"
    static let planning: [Beat] = [
        .think("Read first, then propose. Nothing changes in plan mode.", 1.6), .step(.init(kind: .read, arg: "src/store/index.ts"), 1), .step(.init(kind: .search, arg: "fetch("), 1), .step(.init(kind: .read, arg: "src/net/client.ts"), 1),
        .say("I've read enough to propose something."), .plan(.init(title: "Offline drafts", body: planBody), work),
    ]
}

extension Store {
    func seed() {
        let m = Model.all, H = 3600.0
        func past(_ s: Session, _ prompt: String, _ blocks: [Block.Kind], took: Int, files: [DiffFile] = [], _ st: Session.Status = .idle) -> Session {
            s.turns = [Turn(prompt: prompt, blocks: blocks.map { Block(kind: $0) }, started: s.updated.addingTimeInterval(-Double(took)), took: took, files: files)]; s.status = st; return s
        }
        let sso = Session("Add enterprise SSO", "acme-platform", on: "MacBook Pro", branch: "enterprise-sso", m[0], ago: 40)
        let hooks = Session("Move billing webhooks to a queue", "acme-api", on: "fra-1", branch: "webhook-queue", m[5], .auto, ago: 190)
        let flaky = Session("Fix the flaky checkout test", "storefront", on: "studio-mini", branch: "fix/checkout-flake", m[1], .auto, ago: 20)
        let pg = Session("Upgrade to Postgres 18", "infra", on: "fra-1", branch: "pg-18", m[4], .auto, ago: 30)
        let drafts = Session("Offline drafts for field reports", "field-app", on: "MacBook Pro", branch: "offline-drafts", m[0], .plan, ago: 60)
        sessions = [sso, hooks, flaky, pg, drafts,
            past(Session("Speed up product search", "storefront", on: "studio-mini", branch: "search-index", m[2], .auto, ago: 11 * 60), "Search takes over a second on the big catalogue. Make it fast.", [
                .thought("Ranking happens in JavaScript over every matching row.", 4), .steps([.init(kind: .read, arg: "src/search/query.ts"), .init(kind: .search, arg: "findMany"), .init(kind: .run, arg: "bun run bench:search", out: "p50 1180 ms\np95 2240 ms")]),
                .text("Every match was loaded and ranked in JavaScript. Postgres can do that with an index."),
                .steps([.init(kind: .create, arg: "migrations/0042_search.sql", file: Files.migration), .init(kind: .edit, arg: "src/search/query.ts", file: Files.search), .init(kind: .run, arg: "bun run bench:search", out: "p50 14 ms\np95 31 ms")]),
                .text("Search now takes 14 ms, down from 1.2 seconds.\n\n## What changed\n- `migrations/0042_search.sql` adds a search column and its index\n- `src/search/query.ts` lets Postgres match and rank\n\n```sql\nselect id, title, ts_rank(doc, query) as score\nfrom product, websearch_to_tsquery($1) query\nwhere doc @@ query\norder by score desc limit 24\n```\n\nThe index builds without locking the table, so it can go out in the day."),
            ], took: 412, files: [Files.migration, Files.search], .done),
            past(Session("Dark mode for invoices", "acme-platform", on: "MacBook Pro", m[2], .edits, ago: 2.2 * H), "Invoices ignore dark mode. Fix it.", [.steps([.init(kind: .read, arg: "src/invoice/print.css"), .init(kind: .edit, arg: "src/invoice/print.css")]), .text("Invoices follow the app's theme on screen and still print on white.")], took: 74),
            past(Session("Why did the deploy roll back?", "infra", on: "fra-1", m[7], .auto, ago: 4 * H), "Why did last night's deploy roll back?", [.steps([.init(kind: .run, arg: "kubectl get events", out: "Readiness probe failed: 503"), .init(kind: .read, arg: "deploy/api.yaml")]), .text("The readiness probe gives the API 5 seconds, and the new build needs about 9 to warm its cache. The rollout gave up and went back.\n\nRaising `initialDelaySeconds` to 15 in `deploy/api.yaml` fixes it. I haven't changed anything.")], took: 96),
            past(Session("Tidy the onboarding emails", "acme-api", on: "fra-1", m[3], .edits, ago: 6 * H), "Tidy up the onboarding emails", [.text("The three emails now share one layout, and each says one thing.")], took: 141),
            past(Session("Type the analytics events", "storefront", on: "studio-mini", m[6], .auto, ago: 27 * H), "Give every analytics event a type", [.text("All 41 events are typed. Two were never sent, so I removed them.")], took: 388),
            past(Session("Accessibility pass on checkout", "storefront", on: "studio-mini", m[1], .manual, ago: 30 * H), "Do an accessibility pass on checkout", [.text("Checkout works with VoiceOver from cart to receipt.")], took: 903),
            past(Session("Shrink the Docker image", "infra", on: "fra-1", m[10], .auto, ago: 49 * H), "The image is 1.9 GB. Shrink it.", [.text("The image is 214 MB, down from 1.9 GB.")], took: 265),
        ]
        // The ones at work start partway in, as you'd find them.
        func begin(_ s: Session, _ prompt: String, _ blocks: [Block.Kind], ago: Double, _ beats: [Beat]) {
            Engine.send(prompt, to: s, beats: beats); s.turns[0].started = Date().addingTimeInterval(-ago); s.turns[0].blocks = blocks.map { Block(kind: $0) }
        }
        begin(sso, "Add SAML single sign-on next to email sign-in. Admins should be able to require it once it's verified.", [.thought("Strategies are registered in one list, so this can sit beside email.", 3), .text("I'll start by looking at how authentication is wired up today."), .steps([.init(kind: .read, arg: "src/auth/index.ts"), .init(kind: .search, arg: "Strategy"), .init(kind: .search, arg: "requireSso")]), .text("Email sign-in is registered as a strategy in `src/auth/index.ts`. I'll add SSO next to it.")], ago: 96,
              [.edit(Files.sso), .edit(Files.index), .edit(Files.org), .say("Now the test suite."), .run("bun test auth", why: "Run the auth tests", out: "bun test v1.4.4\n\n 23 pass\n 0 fail\nRan 23 tests across 4 files. [341ms]", 2.8),
               .say("Admins can set up SAML single sign-on from organization settings, and members sign in through their identity provider.\n\n## What changed\n- `src/auth/sso.ts` is new: `SamlProvider` checks the assertion and maps it to a user\n- `src/auth/index.ts` registers it next to email\n- `src/settings/org.ts` has `requireSso`, which only applies once the connection is verified\n\nEmail sign-in works as before, so nobody is locked out while it's set up.")])
        begin(hooks, "Billing webhooks time out when Stripe sends a burst. Move them to a queue.", [.steps([.init(kind: .read, arg: "src/billing/webhook.ts"), .init(kind: .read, arg: "package.json"), .init(kind: .run, arg: "rg -n 'queue|worker' src", out: "")]), .text("The handler does all its work before answering Stripe, so a burst backs up. A queue fixes that, and there are three ways to go.")], ago: 240,
              [.ask(.init(text: "Which queue should the webhooks use?", options: [("Postgres", "Nothing new to run; plenty for this volume"), ("Redis", "Faster, and already used for sessions"), ("SQS", "Managed, but adds an AWS dependency")])) { a in
                  [.say("\(a) it is."), .edit(.init("src/billing/webhook.ts", from: 9, " export async function onStripe(req, res) {\n   const event = verify(req);\n-  await apply(event);\n+  await queue.add(event.id, event);\n   res.status(200).end();\n }")), .run("bun test billing", why: "Run the billing tests", out: " 31 pass\n 0 fail", 2.4), .say("Webhooks now answer Stripe in about 20 ms and do their work from the \(a) queue. Repeats are dropped by event ID.")] }])
        begin(flaky, "checkout.test.ts fails about one run in ten on CI. Find out why and fix it.", [.thought("One in ten smells like timing. Reproduce it under load first.", 5), .text("I've reproduced it: 4 failures in 50 runs under load. Three agents are each following one lead.")], ago: 322,
              [.agents([.init(name: "Trace the cart total", agent: .claude, doing: "Reading src/cart/total.ts"), .init(name: "Check the fake clock", agent: .codex, doing: "Running bun test checkout"), .init(name: "Compare CI runs", agent: .claude, doing: "Fetching the last 20 runs")],
                       [["", "Searching for setTimeout", "Reading src/cart/debounce.ts", "Writing up"], ["", "Reading test/clock.ts", "Running bun test checkout"], ["", "Reading 6 failed logs", "Comparing timings", "Comparing timings", "Writing up"]], 7),
               .cycle([.init(kind: .run, arg: "bun test checkout --rerun 50"), .init(kind: .read, arg: "src/cart/debounce.ts"), .init(kind: .edit, arg: "test/checkout.test.ts"), .init(kind: .search, arg: "advanceTimers")])])
        begin(pg, "Upgrade staging to Postgres 18 and make sure nothing got slower.", [.text("Staging is on a copy of last night's backup. I'm replaying an hour of real queries against both versions.")], ago: 1260,
              [.cycle([.init(kind: .run, arg: "pgbench -f replay.sql"), .init(kind: .read, arg: "plans/orders_by_day.txt"), .init(kind: .run, arg: "psql -c 'analyze orders'"), .init(kind: .web, arg: "postgres 18 skip scan"), .init(kind: .read, arg: "compose/staging.yaml")])])
        begin(drafts, "Field reports get lost when the signal drops. Plan how drafts could work offline.", [.steps([.init(kind: .read, arg: "src/store/index.ts"), .init(kind: .read, arg: "src/net/client.ts")])], ago: 75,
              [.step(.init(kind: .search, arg: "saveReport"), 14), .step(.init(kind: .read, arg: "src/reports/editor.tsx"), 16), .step(.init(kind: .web, arg: "background sync iOS"), 15), .say("I've read enough to propose something."), .plan(.init(title: "Offline drafts", body: Scripts.planBody), Scripts.work)])
        for (s, a) in [(sso, 40.0), (hooks, 190), (flaky, 20), (pg, 30), (drafts, 60)] { s.updated = Date().addingTimeInterval(-a) }
        sso.context = 12; flaky.context = 31; pg.context = 47
    }
}
