import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const tracked = execFileSync("git", ["ls-files", "agents/*.md", "skills/*/SKILL.md"], { cwd: root, encoding: "utf8" }).trim().split("\n");
const agentNames = tracked.filter((path) => path.startsWith("agents/")).map((path) => path.slice("agents/".length, -3)).sort();
const skillFiles = tracked.filter((path) => path.startsWith("skills/") && path.endsWith("/SKILL.md"));
const automaticSkills = [];
for (const path of skillFiles) {
  const content = await readFile(resolve(root, path), "utf8");
  const frontmatter = content.match(/^---\n([\s\S]*?)\n---/);
  assert.ok(frontmatter, `${path}: skill frontmatter is missing`);
  if (!/^disable-model-invocation:\s*true\s*$/m.test(frontmatter[1])) {
    automaticSkills.push(path.split("/")[1]);
  }
}
automaticSkills.sort();
const [system, systemMirror] = await Promise.all([
  readFile(resolve(root, "SYSTEM.md"), "utf8"),
  readFile(resolve(root, "config/SYSTEM.md"), "utf8"),
]);

assert.deepEqual(agentNames, ["builder", "general-purpose", "qa", "scout", "validator"]);
assert.deepEqual(automaticSkills, ["deep-research", "design", "flow-orca", "goal", "planning", "project-memory", "self-update", "testing", "website"]);
assert.equal(system, systemMirror, "SYSTEM mirrors must remain byte-identical");
assert.match(system, /Consequential Action Gate/i);
assert.match(system, /authorization is action-, target-, and method-specific/i);
assert.match(system, /One irreversible effect per approved tool call/i);
assert.match(system, /Stateful test-resource gate/i);
assert.match(system, /NO_STATEFUL_RESOURCES/);
assert.match(system, /DISPOSABLE_VERIFIED/);
assert.match(system, /`INCIDENT`/);
assert.match(system, /stop every mutating command/i);
assert.match(system, /never continue testing[\s\S]{0,140}restore\/recreate user data without explicit authorization/i);

console.log("lean catalog smoke: PASS");
