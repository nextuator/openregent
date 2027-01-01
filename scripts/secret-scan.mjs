/* Looks for keys in all tracked files. Prints file, line and kind, never the value. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const KINDS = {
  "Anthropic key": /sk-ant-[\w-]{20,}/g,
  "GitHub token": /\bgh[pousr]_\w{30,}|github_pat_\w{40,}/g,
  "AWS key": /\bAKIA[0-9A-Z]{16}\b/g,
  "Google API key": /\bAIza[\w-]{35}\b/g,
  "private key": /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  "webhook address": /hooks\.slack\.com\/services\/T\w+|discord(?:app)?\.com\/api\/webhooks\/\d{10,}/g,
};
// The shop's own public map key, in a page saved before keys were removed at capture.
const KNOWN = new Set(["public/runs/torstuebli-ch/run.json Google API key"]);

let bad = 0;
for (const file of execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean)) {
  const text = readFileSync(file, "latin1");
  if (/(^|\/)\.env(?!.*example)/.test(file)) {
    bad++;
    console.error(`${file}: environment file`);
  }
  for (const [kind, re] of Object.entries(KINDS)) {
    const m = re.exec(text);
    re.lastIndex = 0;
    if (!m || KNOWN.has(`${file} ${kind}`)) continue;
    bad++;
    console.error(`${file}:${text.slice(0, m.index).split("\n").length}: ${kind}`);
  }
}
process.exit(bad ? 1 : 0);
