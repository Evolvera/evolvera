## Phase 7 — One issue = one Orca workspace = one real branch (hard rule)

All issue execution takes place inside a workspace created by Orca. The canonical checkout belongs to the coordinator: it coordinates, integrates, and publishes, and is **never** a worker workspace. For any admission/dispatch — including a single issue — section 6 of `references/parallel-execution.md` is required; for multiple simultaneous issues, the full protocol in that reference.

### 7.0 Orca interface contract

The interface below was verified on version 1.4.192 and is **policy**, not a replacement for the guide: load both live guides during preflight (Phase 0) and follow that version's exact surface. Never invent a subcommand or flag; a missing documented flag is `BLOCKED`, not license to improvise.

All orchestration commands (`run-create`, `run-use`, `task-create`, `worker-start`, `dispatch-show`, `worker-show`, `worker-read`, `check`, `send`, `ask`, `reply`, `worker-release`) live in the `orchestration` namespace and are invoked as `ORCA orchestration <subcommand>`. Only `worktree` and `terminal` are top-level. In the table, the Command column always shows the subcommand with its explicit namespace.

| Objective | Command | Usage rules |
|---|---|---|
| Campaign namespace | `orchestration run-create --objective ... --json`; `orchestration run-use --id <id> --json` | One Run per campaign/base mapping; a Run is an inbox/namespace, **not** a scheduler. Before creating or binding, apply 6.0.1: discover/reuse existing execution; use `run-use` only after reconciling ownership, never blind takeover. Internal detail: do not expose the Run to the user as if it were the board |
| Attempt record | `orchestration task-create --spec ... --run <id> --json` | States `pending`/`ready`/`dispatched`/`completed`/`failed`/`blocked`. A Task is an **attempt supervision record**, never an issue, backlog, or source of ACs/status. Create **one Task only at admission**, for the current issue; never pre-create tasks for the whole board. `completed` is an attempt outcome, never proof of merge/satisfied dependency |
| Workspace + branch + PI terminal | `worktree create --repo <selector> --name <name> --issue <N> --base-branch <repository base> --parent-worktree <verified campaign parent> --setup <policy> --json` | Creates the branch and startup shell as a child of the campaign context on that repo/host. **There is no** documented branch-name or attach-to-existing-branch flag: do not invent one. `--parent-worktree` controls sidebar lineage, not the Git base. Read the workspace ID, **real branch**, and terminal handle from the response; never derive the branch from `--name` |
| Prepare before injection | `worktree create` without `--agent` and **without** a work prompt | Allows preparing the PI and checking claim/setup/status before any edit. Inspect and authorize setup policy and default terminals **before** create: they may mutate state even with `--setup skip`. Preserve the wait-for-setup policy |
| Workspace metadata | `worktree set --worktree <exact id> --issue <N> --workspace-status <id> --comment ... --json` | Known statuses: `todo`, `in-progress`, `in-review`, `completed`. `Blocked` is **not** a known Orca status: without a discovered mapping, keep the current status and add a blocker comment; `Blocked` lives in the GitHub Project |
| Dispatch to prepared PI | `orchestration worker-start --task <id> --terminal <exact handle> --run <id> --json` | Adopt the exact PI terminal returned by create. The new-agent path for `worker-start` accepts `--base-branch`, but **not** `--issue`: when the issue link must exist before dispatch, use `worktree create` + adoption of the exact terminal. `--model`/`--effort` apply to Claude/Codex/Cursor and **not** to PI: never pass them to Orca. Before the first dispatch, prove the required base model `openai/gpt-6.1-terra` with `medium` in the prepared PI (restart only when fresh UI does not prove it), following section 6 of the reference; internal coordinator planning/plan-heavy routes keep their own routing. Never create a second agent terminal for the same issue |
| Verification | `orchestration dispatch-show --task <id>`, `orchestration worker-show --dispatch <id>`, `orchestration worker-read --dispatch <id>` | Source of truth for what was injected and what returned |
| Completion event (default) | Native Orca pointer to idle coordinator PI; then `ORCA orchestration check --run <verified run-id> --json` (**without** `--wait`) and `ORCA orchestration check --run <verified run-id> --ack <delivery-id> --json` | No polling, monitor, extension, or new file. The pointer only wakes the coordinator; see 7.4. Timeout/idle/empty `check` is not failure, completion, or a free slot |
| Manual wait (explicit fallback) | `orchestration check --wait --types worker_done,escalation,question --timeout-ms <n> --json` (Task/Dispatch) or `orchestration check --run <verified run-id> --wait --timeout-ms <n> --json` without `--types` (children `PI_REPORT_RUN` without Task/Dispatch) | Only on explicit user request, when runtime push is proven unavailable or unverified, or after a confirmed missed wake; report the gap and arm the fallback instead of abandoning supervised work; never silently substitute for active monitoring. Returns a bounded FIFO batch: process **all** items and acknowledge the exact Delivery only after decisions; re-arm after timeout while workers remain pending (7.4) |
| Communication | `orchestration send --to dispatch:<id>` for guidance; `orchestration ask`/`orchestration reply` for questions | No impersonated `--from`, no lifecycle broadcast, no writing capabilities to GitHub/cache |
| Close terminal | `orchestration worker-release --dispatch <id> --json` | Only on an **owned, settled** terminal; preserves output while the workspace exists (does not survive `worktree rm`). `release_pending`/unknown is not clean and does not free a slot. No fallback that closes the terminal. A reused/pre-existing/unproven terminal is retained |
| Remove issue worktree | `worktree rm --worktree <exact selector> --json` | Only after merge/`Done` and settlement, with authority and proof from 7.6; **one** worktree per call; no `--force` or `--run-hooks`. Without authority/proof: retain it with a reason |

An unknown `worktree create`/`worker-start` result requires **reconciliation**: reread `worktree ps`, `terminal list`, and the dispatch before any new call. Never blindly retry or create a second workspace/terminal for the same issue.

#### Run/Task/Dispatch are runtime supervision, not delivery

Orca requires Run/Task/Dispatch to start a supervised worker. This is an interface requirement, not a second backlog:

- a Task is an **attempt record** for an issue that has **already been admitted**; it references the **exact issue URL** and the **remote-read timestamp** that authorized admission;
- `--spec` carries a **derived, self-contained handoff snapshot** from that moment (ACs, base, real branch, scopes, validation commands), as inline text prepared in memory, never just a file path. Do not create `.md` files solely to carry prompts/handoffs or copy issue bodies into local files. The snapshot is a derived copy, **never authority**;
- the Task has **no** independent authority over backlog, ACs, or status: if it diverges from GitHub, GitHub wins;
- **reread the issue immediately before dispatch**; a material change (ACs, scope, dependencies, base, Status) invalidates the stale snapshot and requires deriving a new one;
- do **not** pre-create Tasks for the entire board or mirror the backlog in Tasks;
- do **not** use Orca `--deps` to model dependencies between GitHub issues. The coordinator checks scheduling gates against remote evidence; Task success never means `Done` or satisfied dependencies;
- PI engineering plans and transient readiness **inside an issue workspace** remain allowed: they are local to that delivery and are not delivery-control state.

### 7.1 Workspace, branch, terminal, and claim policy

| Rule | Detail |
|-------|--------|
| 1 issue → 1 workspace → 1 real branch | Never mix two issues in one branch/workspace; the branch is the one Orca created and returned |
| Workspace | One workspace per issue in this environment; a worker never edits the coordinator's canonical checkout |
| Base | The **base chosen at intake for that repository**, passed in `--base-branch`; never the implicit default. Record the base SHA in the claim |
| Orca parent | Workers in the same campaign on that repo/host are children of the same verified context, passed explicitly with `--parent-worktree`. Do not use `--no-parent` or the active pane to choose the parent. Section 6 of the reference owns resolution and bidirectional verification before dispatch; the Git base remains independent |
| Name | The workspace name is a human label; real identity = workspace ID + returned branch. Legacy branches remain recognized and are never duplicated |
| Executor | A unique, stable `FLOW_EXECUTOR_ID` per issue; GitHub login alone does not distinguish chats/agents |
| Claim | Project/assignee + marker + real branch + workspace/terminal; no individual signal is a sufficient lock |
| WIP | 1 writer per issue/workspace; at most **12 issue PI workers** active in total, within the approved ceiling |
| Dirty state | Dirty state belongs to the workspace where it was observed; another executor never stashes/commits/discards it |
| Preservation | Workspaces, branches, terminals, and reservations **unrelated to the campaign** remain untouched (including WIP, orphaned, stale, reused, pre-existing, or unproven); do not delete, archive, rename, or reassign them |
| Reuse | Only with exact proof of issue, repository, real branch, base, PR, and owner; a similar name, age, or idle terminal is not proof |
| Cleanup | Only a disposable issue worktree created by the campaign, with proven merge/`Done`, settlement, and specific authority, may be removed (7.6); otherwise retain it with a reason. Release terminals only when settled; never delete the remote branch, PR, or issue |

Before the claim, complete Phase 6, inventory existing workspaces/terminals, and classify **all** remote branches, looking for a claim marker, a branch linked to the issue by PR/comment, or a PR whose head represents the same work. A nonconforming branch without a link does not become a claim by assumption. If a linked branch/PR/workspace already exists, reconcile and resume; do not create another. Do not admit if another login/marker owns it, if there are multiple assignees/markers, or if the proposed `FLOW_EXECUTOR_ID` already has WIP.

A handoff requires explicit GitHub evidence (updated assignee/marker and an identifiable comment/decision), resources in a safe state, and new reconciliation. Multiple assignees, markers, or coordinators is `ambiguous`, not implicit collaboration: stop until one responsible owner remains or the user documents another policy.

### 7.2 Admission, workspace, and dispatch as verified transitions

The coordinator admits **serially**, even when implementation will run in parallel. GitHub and Orca offer neither a single transaction nor an atomic cross-machine claim: what exists is visible intent + reread before dispatch.

**Single detailed protocol: `references/parallel-execution.md`, section 6.** Load it before any admission/dispatch, even for one issue; it alone owns the create, terminal, model, mode, Task, `worker-start`, and recovery commands. This section contains only the stages and claim — do not maintain a second protocol here.

1. **In-memory handoff first.** Before creating the workspace, finalize the bounded handoff (ACs, scope, resources, validation, NOT TO DO, grant); after create, add only runtime-derived fields (workspace ID, real branch, terminal handle, SHA). Do not pre-create a Task.
2. **Recheck and publish intent on GitHub** (this section owns the example): resolve the authenticated user with `gh api user -q .login`, assign the issue to that user, and prove they are the sole assignee before the claim marker and `In progress`. A different existing assignee or multiple assignees blocks admission; never remove another assignee automatically. Derive `FLOW_EXECUTOR_ID` **for each new issue** (never inherit it from the coordinator shell for the next issue); reuse an ID only for that exact already-owned issue, taken from its marker. Then reread:

```bash
export EXECUTOR=$(gh api user -q .login)
# New issue: a unique, fresh ID. Existing owned issue: use its marker's ID.
export FLOW_EXECUTOR_ID="pi-$(date -u +%Y%m%dT%H%M%SZ)-$(openssl rand -hex 3)"
BASE="<approved base for this repository>"
BASE_SHA=$(git rev-parse "origin/$BASE")

gh issue edit <N> --add-assignee "$EXECUTOR"
gh issue view <N> --json assignees --jq '.assignees | if length == 1 and .[0].login == env.EXECUTOR then .[0].login else error("FLOW_ASSIGNEE_MISMATCH") end'
gh issue edit <N> --remove-label "status:ready" --remove-label "status:backlog" \
  --add-label "status:in-progress"
gh issue comment <N> --body "$(cat <<EOF
<!-- pi-flow-claim:v1 issue=<N> executor=$FLOW_EXECUTOR_ID base=$BASE@$BASE_SHA -->
Flow Orca: **in progress** a partir de \`$BASE@$BASE_SHA\` (executor ID: \`$FLOW_EXECUTOR_ID\`, GitHub: \`$EXECUTOR\`).
EOF
)"

gh project item-edit --id "$PROJECT_ITEM_ID" --project-id "$PROJECT_ID" \
  --field-id "$STATUS_FIELD_ID" --single-select-option-id "$IN_PROGRESS_OPTION_ID"
flow_project_items   # releia: o item precisa mostrar In progress
```

3. **Resolve the verified campaign parent on that repo/host, authorize setup and default terminals, create the workspace as a child, and verify the link in both directions before injecting work** (exact command and fields in section 6 of the reference).
4. **Uninterrupted unit.** Creation, preparation, and dispatch are one bounded unit. Once the PI is open, the coordinator's next actions are exclusively for this issue: postconditions → base model `openai/gpt-6.1-terra` proven in fresh UI with `medium` → session receipt `EXECUTION_MODE={"mode":"<canonical grant mode>","source":"session"}` → reread the issue → Task → `worker-start` → immediately activate `/goal <Task objective>` in the same terminal → verify the live dispatch and Goal; or explicitly block while preserving the issue. While the issue is unassigned and actionable: no unrelated scouting, no board re-analysis, no opening another PI, and no “progress” response as the end of the turn. Both receipts are required before the Task; without them, block the affected dispatch, preserve the workspace/terminal, and use no fallback or Orca `--model`/`--effort`.
5. **A failed or unknown `worker-start` result** freezes the lifecycle: read `stage`, `effects`, and `residualResources` and reconcile existing workspace/terminal/dispatch **before** any new mutation — no blind retry, no new workspace, no direct-prompt fallback, and no lowering of gates.
6. Record the outcome somewhere that survives the chat: an issue comment with the real branch, base, and verified SHA. Say `worker active` only after reading the live dispatch. Keep the reconciliation table in memory.

The prepared PI **does not edit anything** before this set of postconditions. If any step fails: **stop that issue**, reread everything, and complete only the missing part when ownership remains unambiguous; otherwise record `partial-claim` with the exact branch, assignees, status, SHA, and error. Do not “roll back” by deleting the branch, workspace, or terminal, and do not overwrite the user's work. A blocked issue frees only independent issues that pass the existing safety/isolation gates.

### 7.3 Continuous scheduler

- The scheduler is **work-conserving**: whenever there is a free slot, an `ADMIT` candidate, and no hazard, admit it. There is no immutable wave or wait for everyone to finish.
- **Global ceiling: twelve simultaneous issue PI workers**, across all campaign repositories and hosts. Twelve is a limit, not a target; the ceiling approved at intake may be lower.
- A slot returns only when that writer has **settled safely**: result read, PR/state recorded, Project transition reread, and terminal released (`worker-release` on a settled terminal) or explicitly retained with justification. Retaining the worktree for cleanup without authority/proof does not by itself hold the slot of an already-settled worker. Timeout, idle, silence, empty `check`, or quiet terminal do **not** free a slot.
- A blocked or unknown-state writer that is still alive **keeps** its slot until safe settlement.
- Issues with external blockers do not occupy a slot: move them to `Blocked` with the required user action recorded, along with their dependents, and let the queue continue with independent work.
- **Coordinator action priority:** (1) handle pending questions/results (6.0.1, `check`); (2) first finish an open PI that is still unassigned; (3) dispatch safe independent candidates — prepare them together from the current matrix, but finish one dispatch before creating the next, without waiting for the first worker to complete; (4) only then do limited, punctual observation (event-driven wake in 7.4 is the default, without polling) or useful independent work on **other** issues. Active worker WIP belongs to that worker until `worker_done`, a question, or escalation: the coordinator does not review it, test it, hunt for bugs in it, prepare validation resources for it, or message it about that work; coordinator validation starts after the result. No fixed polling timer or new mechanism; idle never proves activity or permission.
- Do not nest campaigns inside workers or bypass Orca's nesting guards. PI internal roles (planning/builder/QA) may be used **within** the issue, with bounded scope, but never to replace an issue dispatch or create extra workers beyond the ceiling.

### 7.4 During work: PI worker, monitoring, and incidents

- The PI worker owns issue engineering **inside its workspace**. The coordinator owns GitHub, the Orca lifecycle, publication, and integration, unless explicitly and supportably delegated.
- The injected prompt is self-contained and inline: issue and ACs, base and real branch, write scope and forbidden paths, exclusive resources, validation commands, and whether commit/push authority exists. Do not create `.md` files solely for prompts/handoffs. The Task requires waiting for Goal activation before implementation; the coordinator activates `/goal` as a native command, not as text inside `--spec`, following section 6 of the reference. Without authorization, do not commit or push. This is not a PI tutorial.
- Commits and final validation happen **only** on that issue's branch and workspace.
- `/goal` covers only that worker's authorized delivery, excluding the coordinator's PR/merge/deployment. After verified success, the worker sends `worker_done` once and calls `goal_complete` with the current `goal_id` as the final tool (it ends the turn). `worker_done` goes to the Run for its Dispatch using the existing live-guide/handoff form — no `--to`, no `--from`, no duplicate direct terminal message. Before releasing the terminal, also verify `Goal complete` and settlement with no pending continuation. None of these signals replaces GitHub `Done` postconditions.
- Before resuming in a new chat and before every push, fetch again and compare the remote SHA with the latest verified SHA recorded in the issue claim comment. If the remote advanced unexpectedly: stop and reconcile, with no automatic rebase/merge and no overwriting.
- Always use a normal push, never force; a non-fast-forward rejection is a concurrency barrier and requires new reconciliation.
- **Event-driven completion, no polling.** Orca already delivers the event: when a message arrives without a waiter and the Run-owning coordinator PI is idle, it injects `You have <N> orchestration messages. Run \`orca orchestration check --run <id>\`.` and submits Enter; an event that arrives while busy remains unread and is redelivered on the transition to idle. A pending Delivery suppresses another pointer, and an active `check --wait` reserves the types and suppresses the push. The pointer is **only a wake-up**, never `worker_done` or GitHub `Done`; the send receipt `ok: true` proves only that the message was queued, never that the coordinator resumed. On wake: (1) run **one** `ORCA orchestration check --run <verified run-id> --json` without `--wait`; (2) process the **entire** FIFO batch, validating the Run, Task, Dispatch, issue, and explicit verdict; an unexpected, duplicate, or unmatched worker/message ID is not accepted or released — reconcile; (3) answer questions by their existing ID (`reply`, see below); (4) resolve lifecycle/Goal (`goal_complete` corresponding to it, terminal settled, no continuation) **before** ack — the wake arrives at `worker_done` and may precede final `goal_complete`, so `worker_done` never proves Goal; **one** punctual settlement check guided by this completion is allowed (section 8 of the reference), and is not continuous monitoring. If settlement is unproven: do not release, keep the slot and terminal, record explicit retention (reason `settlement pending` + Run/Task/Dispatch/Delivery IDs for re-entry/replay), and truthfully report the pending state; no timer, repeated wait, or loop; (5) acknowledge the exact Delivery with `ORCA orchestration check --run <verified run-id> --ack <delivery-id> --json`, after processing the full batch and resolving every release/retention decision — recorded retention counts as resolved, so an unproven Goal does not freeze the entire inbox, and ack never frees a slot or proves Goal; (6) drain additional bounded batches only while messages are actually pending — never on a timer. Afterward, the coordinator can idle/end the turn while workers run; Orca wakes it. Idle, timeout, or empty `check` is not failure or a free slot. No sleep, wait loops, polling, or repeated terminal reads merely to observe; the only repeated `check --wait` allowed is the native re-arm of the conditional fallback below.
- **Child-event notices (`PI_REPORT_RUN` children).** An `AVISO DE FILHOS (evento automático): [child <worktree>] <kind>: …` line typed into the coordinator terminal (kinds `goal_finished`, `goal_blocked`, `idle`, `prompt`, `quit`, `died`, `job`) is one more wake beside the native pointer; it never replaces `worker_done`, the Run `check`, or settlement. While workers run, the coordinator pauses any own `/goal` and leaves it paused, ends the turn, and does not `sleep`, `watch`, tail, or write no-change updates. On every notice: close out the workers (next bullet), then explicitly check both the slot count and the free RAM, re-read the live board (6.6), and open a worker per 7.0 for every grant-covered ready issue that has none, up to the twelve-slot ceiling and the memory limit. The notice is report evidence only, never `Done`, release, merge authorization, or a free slot; no start, merge, publication, or status authority changes.
- **Close out each worker (required triage).** An Orca wake, worker report, or user statement that workers have finished, stopped, or are idle is the instruction to close out **all** campaign workers now, never a question about what to do. With one fresh read per worker (`worker-read`, `/goal status`, remote branch and SHA, PR, checks), classify: **complete** → follow 7.5/7.6 without asking for instructions (PR on the approved base, base incorporated by normal merge with mechanical conflicts resolved, green checks and independent review of the final head, reusing `PASS` for the same SHA) and merge only if the campaign grant or explicit user authorization in this conversation already covers those merges; otherwise ask **one** consolidated question covering all ready PRs (e.g. “#12, #14, and #15 are complete, PRs are open and conflict-free — do you authorize the merge?”); **incomplete without a blocker** → reconcile without asking: if Goal is still active, guide through the existing Dispatch (`reply`/`send --to dispatch:<id>`); if Goal ended, return the exact remaining work to the **same** PI and workspace as a new attempt using section 6 of the reference, without a new workspace; or complete the coordinator's part yourself; **blocked** → comment on the issue with the exact action that unblocks it, move the card to `Blocked`, reread, and tell the user what action is needed. Leave a worker that is still working untouched. A worker's blocker, question, or pending approval never stops closing out, reconciling, merging, or admitting the others. Report them all in one message.
- **Explicit manual fallback.** Use `check --wait --types worker_done,escalation,question --timeout-ms <n> --json` (7.0) only on explicit user request or when runtime push is genuinely unavailable or unverified for this Run (including a confirmed missed wake: the user reports that reports did not wake the coordinator and the transcript/runtime confirms reports were queued without a wake); report the capability gap once and arm the fallback without asking for new permission — it is a safe internal choice — instead of ending supervised work by telling the user to come back. Select the waiter according to the actual launch/report contract: Task/Dispatch workers use `--types worker_done,escalation,question`; existing children that send status/handoff use `check --run <verified run-id> --wait --timeout-ms <n> --json` without `--types` (children `PI_REPORT_RUN` without Task/Dispatch, so those reports are not excluded); do not fabricate `worker_done` or retroactive IDs. Process **the entire** FIFO batch, acknowledge the exact Delivery only after decisions, and re-arm native `check --wait` after a timeout (a checkpoint, not worker failure) while known workers remain pending; no sleep, polling, repeated terminal reads, or new watchdog/service/extension/timer. Status/handoff is report evidence only, never lifecycle settlement, release, GitHub `Done`, merge authorization, or runtime success. A prompt called “handoff” where the coordinator waits for a result, integration, or continuation is supervision: new issue workers use Task/Dispatch (7.0); only a genuine complete transfer ends after proven delivery, without monitoring. Missing support, status, or Run binding means automatic wake is unverified, not worker failure; the existing inbox (`check --peek`, 6.0.1) is for safe diagnosis on re-entry, not active monitoring. Proof applies to the verified installed version and does not cover every deployment. Answer escalations/questions with `send`/`reply`, with the worker reporting exact task/dispatch/capability and an explicit success/failure verdict.
- **Read the worker without losing position:** use `ORCA orchestration worker-read --dispatch <id> --json` and continue with the returned `cursor`. The response reports `source` and, where applicable, `fallbackReason`: terminal output is a legitimate fallback, not proof of failure. If `source_changed` appears, reread without the old cursor. Never guess a provider session ID or transcript path.
- **A pending question is not a new question:** if `ask` expires or disconnects, resume with `ORCA orchestration ask --resume <message_id> --timeout-ms <n> --json`, using the actual ID already received. The coordinator replies with `ORCA orchestration reply --id <message_id> --body "<response>" --json`. Without a proven ID, inspect the existing inbox; do not blindly repeat the question.
- **Incomplete start:** read `stage`, `effects`, and `residualResources` from the receipt before deciding the next step. Setup still `running` after a timeout does not prove failure; do not restart or replace the worker due to silence. An unknown result follows reconciliation and incident rules, never automatic cleanup.
- **Defect repair:** at most two attempts, each with a new hypothesis; at most one retry when failure is proven transient. After that, stop and report.
- **Incident:** an unexpected post-state in a resource the work does not own freezes affected resources and the corresponding part of the campaign. Read-only diagnosis only; no restore, reseed, cleanup, retry, or recreation without fresh explicit authorization. Unaffected work continues only with proven isolation.
- Extra scope becomes a new backlog issue; do not mix concerns.
- After a push, blocker, handoff, or SHA/stage change, reread affected evidence and record the transition on GitHub (issue comment + reread Project Status).

### 7.5 PR + in review as a verified transition

Run relevant validation in the issue workspace and publish without force. Before creating one, confirm there is no PR for the same head/issue. **For every PR**, obtain one independent review by `validator`, distinct from planning/builder and strictly read-only. Provide at once: base/head SHA, diff/files, approved scope and matrix, CI/tests already run, and known limitations. The review is limited to this material; it does not authorize SSH/external probes, invented paths, repo scanning, or ceremonial suite reruns. A `PASS` already issued for the same head SHA satisfies the gate. Obtain a new review only after the head changes or a concrete blocker is materially fixed. Do not move to `in-review` with a proven in-scope blocker.

```bash
BRANCH="<real branch returned by Orca>"
BASE="<approved base for this repository>"

git push -u origin "$BRANCH"
PR_URL=$(gh pr create --head "$BRANCH" --base "$BASE" --title "<title>" --body "$(cat <<'EOF'
## Summary
...

## Issue
Closes #<N>

## Validation
- [ ] affected-area tests (commands and results)
- [ ] independent review by `validator` (read-only), with no pending blockers
- [ ] environment/validation limitations, if any, documented (do not mark done without an explicit decision)

## Notes
...
EOF
)")

gh issue edit <N> --remove-label "status:in-progress" --add-label "status:in-review"
gh issue comment <N> --body "Flow Orca: **in review** — $PR_URL"
```

Update Project Status and reread the postcondition:

```bash
gh project item-edit --id "$PROJECT_ITEM_ID" --project-id "$PROJECT_ID" \
  --field-id "$STATUS_FIELD_ID" --single-select-option-id "$IN_REVIEW_OPTION_ID"
flow_project_items
# For item `$PROJECT_ITEM_ID`, confirm Status = In review.
```

Reread the PR and issue: URL/number exist, `headRefName` is the real branch, `baseRefName` is the approved base, head SHA is the one validated, PR is in the agreed draft/review state, checks/validation are recorded, and label/Project say `in-review`. If Orca has a mapping, use `worktree set --workspace-status in-review`. Approvals remain required by branch protection/policy; there is no automatic merge. A failed postcondition returns to reconciliation, never duplicate PR creation.

### 7.6 Integration, Done, and settlement

Integration is **serial per repository**, always on the chosen base, never an implicit `main`. Merge requires authorization from the current mode: in SUPERVISIONADO and AUTÔNOMO, explicit approval; in YOLO, the grant covers the merge **after** independent review of the final head SHA and required checks. When merge approval is missing, prepare all ready PRs and ask one consolidated question (7.4); explicit authorization for those merges already given in this conversation remains valid and is not asked for again.

If the base advanced while the PR was waiting, incorporate it only by an authorized normal merge, with the writer stopped at a checkpoint; then rerun affected validation and obtain a new review of the final head SHA. Never force-push, automatically rebase, or merge a PR with stale evidence.

After the merge, prove it remotely before marking `Done`:

```bash
gh pr view <PR> \
  --json number,url,state,headRefName,baseRefName,headRefOid,mergedAt,closedAt,reviewDecision,statusCheckRollup
gh issue view <N> --json number,state,labels,assignees,url
```

`Done` postconditions, all required: `mergedAt != null`; `baseRefName` matches the approved base; head/checks/review comply with policy; independent review of the final SHA; issue **closed** — when the base is not the default and GitHub does not close it automatically, explicitly close it with `gh issue close <N>` referencing the PR; stale labels removed; and Project `Done` **updated and reread**:

```bash
gh project item-edit --id "$PROJECT_ITEM_ID" --project-id "$PROJECT_ID" \
  --field-id "$STATUS_FIELD_ID" --single-select-option-id "$DONE_OPTION_ID"
flow_project_items
# For item `$PROJECT_ITEM_ID`, confirm Status = Done.
```

These are never `Done`: `worker_done`, green exit, task `completed`, open PR, PR closed with `mergedAt=null`, deployment/migration required by ACs still incomplete, or pending user acceptance when required by the ACs.

Final issue settlement: record the outcome in an issue comment and in the reread Project Status; release the terminal with `worker-release` **only** if it is owned and settled (otherwise retain it and say why). The slot returns to the scheduler only after this settlement; retaining a worktree for lack of authority/proof does not hold it. Return to Phase 6 before admitting the next issue.

**Conditional cleanup of the issue worktree.** The sole detailed procedure is `references/parallel-execution.md`, section 10. In brief: after merge/`Done` are proven **and** the lifecycle has settled (Goal finished, no pending continuation/question/Delivery/reuse), the coordinator may remove **one** campaign-created disposable issue worktree with `ORCA worktree rm --worktree <exact selector> --json`, without `--force`/`--run-hooks`, only with specific authority (4.1, including the standing **Reclaim finished children** instruction in `SYSTEM.md`) and fresh proof of owner, repository, host, canonical path, ID, Git record, branch, published PR/SHA, base, `mergedAt`, issue closure, and `Done`. Classify **all** contents — including ignored files, history/refs/reflogs, or saved unpublished work — and preserve anything important outside it; unknown content, aliases/links/children/shared processes/terminals block only this cleanup. No pre-cleanup with `git clean`/`rm`. `worker-release` alone does not preserve evidence after `worktree rm`: it terminates PTYs and deletes the directory, record, metadata, and terminal history. Failure or ambiguous post-state is an incident (read-only freeze, no retry/workaround). Record removal or retention and the reason on the issue. Cleanup is never recovery or authorization to remove orphaned/stale/reused/pre-existing/unproven worktrees.

If only blocked or in-review work remains and no workers are active, end the campaign with a report: delivered work, open PRs, pending user actions, blocked issues, and worktrees removed or retained with reasons.
---

## Phase 8 — Implement the pulled issue

| Issue | Route |
|-------|-------|
| S, local | direct / `builder` |
| M | light pre-plan → builder(s) |
| L / multi-file | `planning` skill → builders |
| High risk | `planning` → smallest suitable builder + selective gates; external operations remain with the coordinator unless the user explicitly requests a subagent; heavy only for exceptional local integration; when the user requests the plan-heavy ensemble, use the `plan-heavy` skill (three briefs + a new coordinator planning session using the original prompt in GPT-6.2 Astra high) |

Always:

1. `agent-guide` before subagents
2. Additional scout if the issue requires new understanding
3. Every coordinator/scout/builder/tester used within the issue receives only that issue's Orca workspace and its ownership contract; no agent may edit the coordinator's canonical checkout or another workspace, and none replaces an issue dispatch
4. Identify existing tests for the affected area
5. Add a new test only for a fixed bug or uncovered contract, when inexpensive
6. Use `planning` for L/complex work
7. Before the PR, run tests for the affected area and static checks touched by the change; no full suite, coverage hunt, or test refactoring by default
8. Before opening **any PR**, ensure one independent `PASS` from `validator` for the final head SHA; reuse an existing PASS for that SHA and never relaunch because of optional metadata or a false positive outside the matrix
9. Record commands, results, and bounded assessment in the PR; if a required layer cannot run, state the reason, risk, and next action
10. Do not advance to `done` if there is an issue-caused failure or a proven in-scope blocker; report an unrelated pre-existing failure, do not pursue it
11. Plans in `.pi/plans/` referencing `#N`

In high-risk areas (auth, authorization/PII, money, webhooks, migrations, upload, and deployment), area tests include the adverse scenarios directly touched by the change. Once behavior is proven, stop testing.

If the coordinator planning produces a large plan: **show a summary and ask for OK** before builders.

---

## Phase 9 — “continue project X” mode

When the user does **not** provide a new list, but asks to continue:

```txt
"continue the project", "continue the board", "next issue",
"go ahead in repo X", "what is ready?",
"what can run together?", "pick another without conflicts"
```

### Playbook

1. `cd` / confirm repo X (path or `owner/name`)
2. Lightweight permission gate (`gh issue list` works?) + Orca preflight when executing
3. Run **full re-entry** (Phase 6) in a new chat, after compaction/handoff/anomaly, or without a baseline: fetch/prune, Project, issues, claim markers, all-state PRs, remote branches, and Orca workspaces/terminals; in the same uninterrupted session with a baseline, campaign delta from 6.0 replaces a full rerun for the next candidate. Approved continuation uses Phase 6/7, not a new scout/proposal/intake cycle
4. Classify/repair or report anomalies; preserve all existing WIP and calculate only independent candidates for free slots
5. Derive the DAG and reconciliation table in memory from the README grant, issue bodies, and board; optional local history comes last and only as a hint, and its absence never recreates the backlog or blocks resume
6. Emit a resume report with `lastVerifiedAt`, claim/PR/SHA/workspace evidence, and next admissions
7. Apply the recorded mode: if the grant already covers this action/target/method, proceed without repeating the question; if the mode is SUPERVISIONADO or the request is informational only, stop for OK
8. Reconcile the candidate again immediately before the claim; admit only if assignee/claim/branch/PR/workspaces/hazards/slots allow
9. Execute every transition with verified and reread postconditions, record evidence on GitHub, and deliver according to the grant
10. After verified done and safe settlement, return to Phase 6 with the slot free

### What **not** to do when continuing

- Read cache/chat before remote state and treat it as truth
- Recreate the backlog because `.pi/flow`/`.pi/memory` disappeared
- Ask again about an already-approved base/mode when facts have not changed
- Start a new module-scout/proposal/intake cycle for an already-contracted issue; or delegate to the PI discovery that DoR should have completed
- Admit a backlog issue without DoR, with an open external blocker, or already claimed by another executor
- Work on a random branch or in the coordinator's canonical checkout
- Advance cards without verifying postconditions, rereading the Project, and recording evidence on GitHub

---

## Phase 10 — Reports

After **each** verified transition — issue created/refined/ready, admission/claim, workspace created, relevant push/SHA, blocker/handoff, PR, review status, merge/done, settlement, and terminal release/retention — record it on **GitHub**: update and reread Project Status, plus an issue comment when there is new evidence (branch, SHA, PR, blocker, handoff). Change the grant in the Project README only when the grant itself changes, with explicit OK, preserving the rest of the text. Edit the issue body only when ACs, scope, or dependencies change materially. Do not write the desired state before proving the remote postcondition.

Required compact resume report:

```md
## Flow Orca resume — OWNER/REPO
- Remote verified at: 2026-07-09T12:00:00Z
- Authority read: Project <number|not configured>; issues/claims/PRs; remote branches; Orca workspaces/terminals
- Campaign: mode=…; base per repo=…; ceiling=12; approved concurrency=…; active issue PI workers=…
- Board: backlog=… ready=… in-progress=… in-review=… blocked=… done=…
- Grant (Project README): mode/bases/ceiling/named ops=…; approval provenance=…; derived DAG: current layer=…; executable issues=…
- Executor / WIP: `<FLOW_EXECUTOR_ID>` / login — #N | none
- Claim evidence: marker=…; assignee=…; actual branch=<branch>@<sha> off <base>; workspace=present|reserved-remote|none
- PR evidence: #P <url> — OPEN|CLOSED|MERGED; head/base=…/…; mergedAt=…; checks/review=…
- Coordinator checkout: branch@SHA=…; tree=clean|dirty (owned paths summarized)
- Reconciled claims/workspaces: active=… reserved-remote=… partial/ambiguous/orphan/stale-candidate/incident-frozen=…
- External blockers: issue → required user action
- Anomalies repaired/open: ...
- Next: resume #N | admit #M (awaiting OK unless the campaign grant already covers it)
```

When there is more than one claim/WIP, also use the required **Flow Orca concurrent resume** table from `references/parallel-execution.md`; a single-issue summary must not hide other executors/workspaces.

Where each thing lives:

```txt
GitHub Project README   # ## Campaign grant: scope, bases, mode, ceiling, named operations, provenance
GitHub issue body       # ACs, scope, dependencies (URLs + gate), write/validation/resource scopes
GitHub issue comments   # claims, progress, results, blockers
GitHub Project Status   # operational authority for the board
In memory               # derived DAG, topological order, candidate/hazard matrix, reconciliation table

.pi/flow/<project-slug>/   # OPTIONAL, read-only history/draft, no authority;
                           # nothing here is required to produce, reconcile, migrate, or publish
```

---

## Stop rules

Stop / educate / ask when:

- Skill invoked with no repo, list, or outcome (and no existing board to continue)
- Insufficient GitHub permission
- Incomplete Orca preflight: unresolved executable, unavailable live guide, or `status` not ready
- The action would require an undocumented Orca flag/subcommand (branch name, attach to an existing branch, `--issue` on `worker-start`, `--model`/`--effort` for PI)
- Base per repository or campaign mode is not yet recorded, or the grant does not cover the current action/target/method
- Missing or contradictory remote authority: Project README without a readable `## Campaign grant` or approval provenance, dependency without a fully qualified URL or gate, conflict between body/Status/grant — block affected issues and reconcile; never infer permission from a local file or editable remote text
- PROJECT_MAP does not yet exist and someone asks for issues “right now” in an unknown project
- Ambiguity about what the list means by “implement now”
- Material question without OK (scope, priority, XL split, auth/pay/security)
- XL effort without split criteria
- Any dirty workspace with unknown ownership changes or changes from **another** issue/branch
- Attempt to reuse issue A's branch or workspace for issue B
- Inconsistent board, divergent claim marker/assignee/branch/workspace, duplicate branch/PR/workspace, or ambiguous handoff
- Ambiguous legacy claim under the old reservation scheme, or two coordinators for the same campaign
- Concurrent candidate with `UNKNOWN` write scope, exclusive resource, validation resource, or independence
- Treating a remote claim without a local workspace as free, or takeover based only on age/apparent inactivity
- Concurrency ceiling exceeded, slot “freed” by timeout/idle, or `FLOW_EXECUTOR_ID` already has WIP
- Unknown create/dispatch result (requires reconciliation, never blind retry)
- Incident: unexpected post-state in a resource the work does not own — freeze and diagnose only; failure of the work itself (crash, kill, timeout, failed test) is ordinary work: fix it and resume within approved limits
- Recovery would require force push, destructive reset, silent remote deletion, workspace removal, or weakening approval/review
- Cleanup without specific authority, proof of ownership/content/recovery, or with ambiguous effect/non-disposable resource (retain with a reason)
- Two repair failures without a new hypothesis

---

## Anti-patterns

- Creating issues blindly because the user only said “run the campaign”
- Creating a control issue, parallel backlog, or local plan/schedule/DAG/index/state file to “help” delivery
- Pre-creating Orca Tasks for the entire board, or using Orca `--deps` to model dependencies between GitHub issues
- Treating a handoff snapshot, Task, or editable remote text as authority for scope, ACs, status, or permission
- Asking 15 generic questions **before** scouting the repo
- Inventing a “nice” backlog without a request
- Guessing priority/effort without a PROJECT_MAP
- Skipping the REVIEW GATE
- Duplicating already-open issues
- Coding directly from **backlog** without passing through **ready**
- Two cards in progress on the same branch, workspace, or `FLOW_EXECUTOR_ID`
- Calculating the branch from the workspace name instead of reading the real branch from the response
- Inventing an Orca flag, or changing the PI agent/model to fit `--model`/`--effort`
- Trusting `git branch -a`, an isolated workspace, chat, or local history as complete proof of state
- Calling GitHub+Orca transitions “atomic,” or proceeding after a postcondition fails
- Creating a second reservation branch/service to simulate the old mutual-exclusion scheme
- Forgetting to update **and reread** the Project/label when creating a workspace/PR or recording a blocker
- Injecting work before claim + workspace + status have verified postconditions
- Leaving a PI open and unassigned while doing repeated scouting, re-analyzing the board, opening another PI, or ending the turn with a “progress” response
- Dispatching without activating the Task's `/goal`; assuming `/goal` written in `--spec` activates the command; or creating `.md` solely to carry prompts
- Inheriting `FLOW_EXECUTOR_ID` from the shell for the next issue; or retrying `worker-start` after error/unknown result without reconciling `stage`/`effects`/`residualResources`
- Restarting the PI when fresh UI already proves `openai/gpt-6.1-terra` with `medium`, or treating a command echo/settings as proof of model/mode
- Giving the worker the canonical checkout, another workspace, or undeclared GitHub/cleanup authority
- Assuming a present workspace means a live process, a timeout means failure, or local absence means the claim is free
- Running concurrently only because paths look different, ignoring contracts, generators, lockfiles, migrations, and validation resources
- Treating YOLO as a safety bypass, or treating a user-pasted example as authorization
- Restoring, reseeding, or cleaning a resource after an unexpected mutation without fresh authorization
- Deleting, archiving, or reassigning another party's, orphaned, stale, reused, pre-existing, or unproven workspace/branch/terminal
- Removing an issue worktree without proven merge/`Done` and settlement, without specific authority, using `--force`/`--run-hooks`/`git clean`/`rm`/`git worktree`/prune/terminal close, or treating clean `git status` as proof (ignored files, history, and refs matter); or using cleanup to recover from an incident
- Repeated polling, sleep, or terminal reads merely to observe, or repeated `check --wait` outside the conditional fallback in 7.4; ending supervised work while relying on unverified wake or treating `ok: true`/status/handoff as resumption, `worker_done`, or release; treating the pointer/idle/empty `check` as `worker_done` or a free slot; or sending duplicate `worker_done` via `--to`/`--from`/direct terminal
- Skipping coordinator planning for L/XL
- Marking Done without merged PR (`mergedAt`), review/checks, closed issue, and reread status
- Swallowing a permission error
- Naming specific people in the access checklist (always keep it generic for the user)

---

## Quick start (coordinator)

### A) New list → Project + issues + DAG + campaign
1. Educate if incomplete
2. Permission gate + Orca preflight
3. Scouts by module → evidence-based map presented in chat, no local file
4. Draft + **REVIEW GATE** → OK
5. Campaign intake: base per repository + mode + ceiling + named operations
6. Project/labels + create issues/cards (`Blocked` additive on the board)
7. Record the campaign grant in the Project README's `## Campaign grant` section (preserving the rest of the text) and dependencies/scopes in issue bodies; reread to prove it
8. Record external blockers and start scheduling according to the mode

### B) Continue a project / board
1. Confirm repo/Project and Orca preflight; full re-entry in a new chat/without baseline (campaign delta from 6.0 in the same uninterrupted session with baseline); approved continuation goes directly to Phase 6/7
2. Reconcile Project + issues/claims/PRs + remote branches + workspaces/terminals, and derive the DAG in memory from the grant and bodies
3. Resume existing WIP and fill free slots with all eligible nodes ranked by the Phase 6 selection order
4. Approval according to the recorded mode (do not repeat an unchanged grant)
5. Verified admission: marker + assignee + reread `In progress` → `worktree create` with the repo base → real branch/terminal → `worker-start` on the exact terminal → activate and prove `/goal` for the same Task, with no prompt file
6. Implement → validate → PR on the chosen base → `In review` → authorized serial merge → `mergedAt` + issue closed → reread `Done`
7. Settle safely (terminal released or retained), record the outcome on GitHub, free the slot, and remove the worktree only if authorized and proven (7.6); otherwise retain it with a reason

### C) New chat → discover concurrent work without repeated context
1. Resolve the repo from cwd and run full re-entry: a new chat never uses delta or the single-issue fast path
2. Read `references/parallel-execution.md` and inventory the board, claims, PRs, branches, and workspaces/terminals
3. Reconcile DAG/dependencies and build a collision matrix with all WIP
4. Recommend the best `ADMIT` candidates within available slots, or state that no concurrent option is safe
5. Admit serially: preflight, executor ID, visible intent, Orca workspace, reread, only then dispatch
6. Integrate PRs serially on the chosen base and revalidate the rest after each merge

### Mental command

```txt
/skill:flow-orca
User: [list] — create issues and run the campaign

/skill:flow-orca
User: continue project X / next issue

/skill:flow-orca
User: what can run together with what is already in progress?
```

Sacred order: **reread GitHub + Orca workspaces/terminals → reconcile Project/issues/claims/PRs/branches + README grant → derive the DAG in memory → prove independence or serialize → propose → applicable grant/OK → serial admission of 1 issue / 1 workspace / 1 real branch / 1 executor → verify and reread every transition → integrate serially into the chosen base → settle safely → return to the board**.
