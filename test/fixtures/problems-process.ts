// A process that keeps its problems as `cavvy serve` and `cavvy host run` do (src/server/problems.ts), and then has
// one: `reject` (a promise nobody waits for) or `throw` (an exception nothing catches). For test/problems.test.ts.
const { keepRejections, processProblems } = await import("../../src/server/problems");

const [source, what] = process.argv.slice(2);
const said: string[] = [];
keepRejections(processProblems(source as "server" | "host"), (m) => said.push(m));
if (what === "reject") {
    void Promise.reject(new Error(`couldn't read /Users/alice/work/notes.txt with sk-ant-api03-${"k".repeat(40)}`));
    setTimeout(() => {
        process.stdout.write(JSON.stringify(said));
        process.exit(0);
    }, 100);
} else
    setTimeout(() => {
        throw new TypeError("thrown by a timer");
    }, 1);
