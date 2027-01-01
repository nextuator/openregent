/* npm audit that fails on any high or critical advisory except the ones we handle ourselves. */
import { spawnSync } from "node:child_process";

// cheerio 1.2 is the newest release and doesn't work with the repaired versions of these. lib/audit.ts (assertParsable)
// keeps the nested pages they choke on away from them. Remove the list when cheerio has an update.
const GUARDED = new Set(["cheerio", "cheerio-select", "css-select", "domutils", "htmlparser2"]);

const out = spawnSync("npm", ["audit", "--json"], { encoding: "utf8", shell: false }).stdout;
const found = JSON.parse(out).vulnerabilities;
if (!found) throw new Error("npm audit gave no answer");
const open = Object.values(found).filter((v) => ["high", "critical"].includes(v.severity) && !GUARDED.has(v.name));
for (const v of open) console.error(`${v.severity}: ${v.name} ${v.range}`);
process.exit(open.length ? 1 : 0);
