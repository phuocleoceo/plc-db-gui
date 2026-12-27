// Compares the commands the UI calls (src/lib/bindings.ts) with those registered in
// Rust (src-tauri/src/lib.rs). A typo on either side only fails when it is called.
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const names = (text, pattern) => new Set(Array.from(text.matchAll(pattern), (m) => m[1]));

const called = names(read("src/lib/bindings.ts"), /invoke<[^(]*>\(\s*"(\w+)"/g);
const registered = names(read("src-tauri/src/lib.rs"), /^\s*commands::\w+::(\w+),?$/gm);

const missing = [...called].filter((name) => !registered.has(name));
const unused = [...registered].filter((name) => !called.has(name));
if (called.size === 0 || registered.size === 0) missing.push("(no commands found: check the patterns)");
if (missing.length > 0) console.error(`Called but not registered: ${missing.join(", ")}`);
if (unused.length > 0) console.error(`Registered but never called: ${unused.join(", ")}`);
if (missing.length + unused.length > 0) process.exit(1);
console.log(`${called.size} commands match.`);
