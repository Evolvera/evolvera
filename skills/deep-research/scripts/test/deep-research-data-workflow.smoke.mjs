import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (path) => readFile(resolve(root, path), "utf8");
const labels = ["creative", "critical", "explorer", "methodical", "skeptical", "data", "auditor"];
const [skill, ...references] = await Promise.all([
  read("skills/deep-research/SKILL.md"),
  ...labels.map((label) => read(`skills/deep-research/references/${label}.md`)),
]);

assert.match(skill, /Use `general-purpose` for each separate research assignment and a fresh independent audit/);
assert.match(skill, /references\/<perspective>\.md/);
assert.match(skill, /creative, critical, explorer, methodical, skeptical, data or auditor/);
assert.match(skill, /structured-data work is materially needed/i);
assert.match(skill, /Do \*\*not\*\* launch it for qualitative\/discovery research/i);
assert.match(skill, /RESEARCH_DIR=<PROJECT_ROOT>\/\.pi\/research\/<slug>/);
assert.match(skill, /ETL_DIR=<RESEARCH_DIR>\/etl/);
assert.match(skill, /exactly `pipeline\.py`, `derived\.json`, and `manifest\.json`/);
assert.match(skill, /Never fabricate findings, URLs, or excerpts/i);

for (let index = 0; index < labels.length; index += 1) {
  assert.ok(references[index].trim().length > 0, `${labels[index]} reference is empty`);
}

const data = references[labels.indexOf("data")];
assert.match(data, /## Data → Information → Knowledge discipline/);
assert.match(data, /separate \*\*measurement\*\*[\s\S]*\*\*comparison\*\*[\s\S]*\*\*inference\*\*[\s\S]*\*\*recommendation\*\*/);
assert.match(data, /correlation[\s\S]{0,80}(?:causation|causal)/i);
assert.match(data, /Create exactly these durable ETL artifacts in `ETL_DIR`.*`pipeline\.py`, `derived\.json`, and `manifest\.json`/s);
assert.match(data, /Execute the pipeline once against the public source/);
assert.match(data, /Never read `\.env`, credentials, auth stores, project files/i);
assert.match(data, /Never send authentication, cookies, tokens, API keys, POST\/PUT\/PATCH\/DELETE requests/i);
assert.match(data, /etl_artifacts:/);
assert.match(data, /knowledge_conclusions:/);
assert.match(data, /data_lineage:/);
assert.match(data, /interpretation_boundary: null/);

const auditor = references[labels.indexOf("auditor")];
assert.match(auditor, /read the supplied `pipeline\.py`, `derived\.json`, and `manifest\.json`/);
assert.match(auditor, /Verify the \*\*Data → Information → Knowledge\*\* chain/);
assert.match(auditor, /Reject causal wording unless the supplied evidence supports causation/);
assert.match(auditor, /Cite the official source URL, never a local ETL artifact path/);

console.log("deep-research references and ETL smoke: PASS");
