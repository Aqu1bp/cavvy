// Typechecks the phone's core. What it takes from src/ and gui/ is checked by their own projects, with their own
// types (a browser's and Bun's disagree on a few), so only what's wrong in mobile/ counts here.

import { join } from "path";

const run = Bun.spawnSync([join(import.meta.dir, "../../gui/node_modules/.bin/tsc"), "--noEmit", "--pretty", "false", "-p", import.meta.dir], { cwd: join(import.meta.dir, "../..") });
const lines = run.stdout.toString().split("\n");
let mine = false;
const wrong = lines.filter((l) => (l.startsWith(" ") ? mine : (mine = l.startsWith("mobile/") || l.startsWith("error"))));
if (wrong.length) console.log(wrong.join("\n"));
process.exit(wrong.length ? 1 : 0);
