import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tempDir } from "./helpers/isolate";

// Exercise the real runner, including Bun's path filters and JUnit output, on tiny stand-ins.
const size = "perf-size.test.ts";
const ordinary = ["a.test.ts", "z.test.ts"];

function run(files: string[], fail?: string, spaced = false) {
    const cwd = tempDir("cavvy-shard-");
    mkdirSync(join(cwd, "scripts"));
    mkdirSync(join(cwd, "test"));
    const script = "scripts/test-shard.ts";
    copyFileSync(join(import.meta.dir, "..", script), join(cwd, script));
    for (const file of files) {
        writeFileSync(join(cwd, "test", file), `
            import { expect, test } from "bun:test";
            import { appendFileSync } from "fs";
            test("${file}", () => {
                appendFileSync("runs", "${file} " + process.pid + "\\n");
                expect("${file}").not.toBe(${JSON.stringify(fail)});
            });
        `);
    }
    const runner = (...args: string[]) => Bun.spawnSync([process.execPath, "--no-env-file", script, ...args], { cwd });
    const out = spaced ? ["--reporter-outfile", "junit.xml"] : ["--reporter-outfile=junit.xml"];
    const result = runner("1", "1", "--reporter=junit", ...out);
    const runs = readFileSync(join(cwd, "runs"), "utf8").trim().split("\n").map(line => line.split(" "));
    expect(runs.map(([name]) => name).sort()).toEqual([...files].sort());
    const reports = readdirSync(cwd).filter(name => name.endsWith(".xml")).sort();
    expect(runner("--timings", ...reports).exitCode).toBe(0);
    const timings = JSON.parse(readFileSync(join(cwd, "test/timings.json"), "utf8"));
    expect(Object.keys(timings)).toEqual(files.map(f => "test/" + f).sort());
    return { reports, pid: Object.fromEntries(runs), code: result.exitCode };
}

test("heap reads have their own process and the rest of the shard stays together", () => {
    const { reports, pid, code } = run([...ordinary, size]);
    expect(code).toBe(0);
    expect(pid[size]).not.toBe(pid["a.test.ts"]);
    expect(pid["a.test.ts"]).toBe(pid["z.test.ts"]);
    expect(reports).toEqual(["junit-size.xml", "junit.xml"]);
});

test("a failure in either process fails the shard and both reports survive", () => {
    for (const fail of [size, "a.test.ts"]) {
        const result = run([...ordinary, size], fail, true);
        expect(result.code).toBe(1);
        expect(result.reports).toHaveLength(2);
    }
});

test("a shard with only one group keeps its original report name", () => {
    for (const files of [[size], ordinary]) {
        const result = run(files);
        expect(result.code).toBe(0);
        expect(result.reports).toEqual(["junit.xml"]);
    }
});
