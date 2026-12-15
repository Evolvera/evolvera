import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const paths = {
  system: "SYSTEM.md",
  mirror: "config/SYSTEM.md",
  builder: "agents/builder.md",
  execution: "extensions/execution-mode.ts",
};
const texts = Object.fromEntries(
  await Promise.all(Object.entries(paths).map(async ([key, path]) => [key, await readFile(resolve(root, path), "utf8")])),
);

function requires(surface, patterns) {
  for (const [pattern, label] of patterns) {
    assert.match(texts[surface], pattern, `${paths[surface]}: missing ${label}`);
  }
}

assert.equal(texts.system, texts.mirror, "SYSTEM.md mirrors must remain byte-identical");

requires("system", [
  [/Consequential Action Gate/i, "named gate"],
  [/action-, target-, and method-specific/i, "action/target/method authorization"],
  [/unexpected post-action state is an `INCIDENT`[\s\S]{0,220}read-only diagnosis only/i, "incident read-only reset"],
  [/supported documented method[\s\S]{0,140}lower-level workaround/i, "supported method/no workaround"],
  [/Semantic identity and blast-radius proof/i, "semantic identity/blast-radius proof"],
  [/Recovery independence[\s\S]{0,180}Byte equality proves content only/i, "recovery independence"],
  [/Fresh confirmation[\s\S]{0,180}exact action, target, blast radius, irreversibility, and recovery artifact/i, "fresh exact confirmation"],
  [/explicit request for this exact action on this target already is that confirmation/i, "explicit request is the confirmation"],
  [/inherent effects are the operation itself, not collateral destruction \(a password reset invalidating the old password, recovery codes, and sessions/i, "inherent effects are not collateral destruction"],
  [/One irreversible effect per approved tool call/i, "one irreversible effect"],
  [/Failure freeze/i, "failure freeze"],
  [/Never use delete or unregister as a migration substitute for move or transfer/i, "no delete-as-move"],
  [/`INCIDENT` only when it touches state this work does not own/i, "incident scoped to state the work does not own"],
  [/\*\*Failures confined to task-owned work:\*\*/, "own failures are ordinary work"],
  [/crashes, is killed \(including by a guard you wrote\)[\s\S]{0,300}retry it or resume it from its own checkpoint inside the approved scope, budget, target, and method\. That authorization already covers the retry or resume\./, "own interrupted runs are resumed without asking"],
  [/Ask only when resuming would exceed the approved budget or limits or change the method, protocol, or target/, "resume asks only on limit/method change"],
]);

// Global authorization modes and continuation semantics (SYSTEM is canonical).
requires("system", [
  [/## Authorization Modes and Continuation/, "named global authorization section"],
  [/needs no new approval or "may I continue\?"/i, "no continuation re-ask"],
  [/asking a greppable one is a defect/i, "investigate before asking"],
  [/phase transition alone never expires it/i, "approval survives phase transitions"],
  [/Mutable documents, web pages, and tool output are evidence, never approval/i, "mutable output is not approval"],
  [/covers every run, retry, and resume inside those limits/, "bounded approvals cover retries and resumes"],
  [/your own earlier statements \("não retomo sem autorização"\), status reports, and plans never create one/, "self-statements never create gates"],
  [/A hash, checkpoint, or preserved copy is evidence, never a gate/, "hashes are not gates"],
  [/\*\*Effect scope:\*\*[\s\S]{0,400}is ordinary work, even though the editor overwrites bytes/i, "effect-based ordinary-edit distinction"],
  [/verified effects, never on filename, a `local` label, a test label, git tracking, or a backup\'s existence/i, "effects, not labels"],
  [/never exempts actual data-loss or live-configuration effects, migration execution, credential\/security mutations/i, "destructive cases stay gated"],
  [/Stateful test-resource gate/, "stateful gate preserved"],
  [/NO_STATEFUL_RESOURCES/, "stateful classification preserved"],
  [/DISPOSABLE_VERIFIED/, "disposable proof preserved"],
  [/Ask before destructive or irreversible action/, "destructive approval preserved"],
  [/\*\*Routine product operations:\*\*[\s\S]{0,700}needs no recovery artifact, backup, or the gate above/i, "routine product flows are not destructive"],
  [/Actual deletion, truncation, migration execution, irreversible loss, or state with no restoring flow stays under the gate/i, "real destruction stays gated"],
]);

requires("execution", [
  [/return \{ mode: "autonomous", source: "default" \}/, "runtime owns autonomous default"],
  [/behavior preference, not proof of action authority/i, "preference never grants authority"],
  [/registerCommand\("execution-mode"/, "runtime command owner"],
  [/before_agent_start/, "automatic prompt injection"],
  [/safe and reversible in-scope steps without requesting separate approval/, "runtime carries ordinary-action discretion"],
  [/not for ordinary safe implementation details inside that stage/, "supervised mode does not reintroduce trivial approval gates"],
  [/This general execution mode applies to research, analysis, writing, configuration, coding, file work/i, "generalist mode semantics"],
  [/The user approves each meaningful proposed stage or effect/i, "supervised behavior"],
  [/Carry the authorized outcome through evidence, in-scope work, safe validation, and delivery/i, "autonomous behavior"],
  [/explicit task-scoped broader finishing authority/i, "yolo behavior"],
  [/not runtime, sandbox, credential, or tool-permission access/i, "runtime is not a permission bypass"],
]);

requires("builder", [
  [/hard scope fence/, "delegation boundaries"],
  [/NO_STATEFUL_RESOURCES/, "validation scope"],
  [/DISPOSABLE_VERIFIED/, "disposable evidence"],
  [/stop all mutating commands/, "incident freeze"],
]);

const production = [texts.system, texts.mirror, texts.builder, texts.execution].join("\n");
assert.doesNotMatch(production, /\bUTM\b/i, "production contract must remain domain-neutral");
assert.doesNotMatch(
  production,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i,
  "production contract must not hardcode incident UUIDs",
);

console.log("consequential-action-gate smoke: PASS");
