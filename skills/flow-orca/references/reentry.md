## Phase 6 — Re-entry + read the Kanban like an engineer (required)

Before admitting any issue — including in a new chat or when the user says **“go on”**, **“continue”**, **“next”**, or **“what can run together?”** — reconstruct delivery without asking the user to repeat context. The authority order is:

1. **GitHub Project Status** — required for delivery in this skill; labels are only a temporary fallback for history/approved migration;
2. **issue/assignee + claim marker + PR on GitHub**;
3. **remote branches and current SHAs**;
4. **Orca workspaces, terminals, and dispatches** (live execution evidence);
5. **optional** local history `.pi/flow/<project-slug>/`, if it exists;
6. `.pi/memory/` and chat context.

On authorized campaign resume, reconcile all owned workspaces under `parallel-execution.md` §10, including released workers and closed issues absent from the active board. Informational requests remain read-only.

Sources 5 and 6 are read-only hints with no authority. Re-entry must work **entirely without them**.

Reconcile conflicts across sources; never erase them using whichever source seems convenient. A fresh read invalidates old facts. `.pi/flow` is rebuildable and is never a lock, claim, or reason to recreate a missing backlog. An Orca workspace missing from this host does not release a remote claim: the work may be on another host.

### 6.0 Remote re-entry: full, fast path, and campaign delta

After compaction or loss of context, use full re-entry: the chat summary is a hint, never the current inventory or proof of authority. Persistence is not automatic synchronization.

**Fast path (same session, same WIP issue):** if the coordinator has already completed full re-entry in this session, is on the same WIP issue, and no anomaly/handoff has occurred since then, reread the WIP issue, claim marker, PR, remote branch, **and assigned Orca workspace/terminal**. If everything matches, proceed. A divergence, issue change, new chat, handoff, or anomaly exits the fast path.

**Campaign delta (same uninterrupted session, different candidate):** only when **all** preconditions hold: full re-entry (baseline) has already completed in this session; there has been no compaction, context loss, new chat, handoff, or anomaly since then; the grant, repository/repositories, base/base branches, and coordinator are unchanged. Each admission still requires **current** evidence of occupancy across the whole campaign: Project item Status (including the truncation check), all active claims and PRs, inventory of remote branches with SHAs (`git fetch --prune origin` + `git ls-remote --heads origin`), and reachable Orca workers (`worktree ps`, `terminal list`, and active dispatches). Reread rows changed since the baseline, the current candidate's body/claims, gates for transitive dependencies, and the contract for **every** active WIP for collisions. A known contract is reused only after comparing its identity and body from the current remote read (which may come from a batch query) with the baseline; `updated_at` alone does not prove identical content. Reconcile new or unknown rows. It is not required to reread closed-issue history or every module for each candidate. A new unexplained branch/claim/conflict, or incomplete inventory (truncated, unreachable, ambiguous), returns to full re-entry. Compaction, new chat, handoff, and anomaly require full re-entry — never delta.

**Full re-entry** — execute in this order at the start of a new chat, after compaction/context loss, handoff or anomaly, whenever there is no valid session baseline, and whenever delta falls back to full re-entry:

```bash
REPO_NWO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
OWNER=${REPO_NWO%/*}
REPO=${REPO_NWO#*/}
DEFAULT=$(gh repo view --json defaultBranchRef -q .defaultBranchRef.name)
EXECUTOR=$(gh api user -q .login)
git fetch --prune origin

# Discover Projects v2 linked to the repo without relying on prior chat/cache.
gh api graphql --paginate \
  -F owner="$OWNER" -F repo="$REPO" \
  -f query='query($owner:String!,$repo:String!,$endCursor:String){
    repository(owner:$owner,name:$repo){
      projectsV2(first:100,after:$endCursor){
        nodes{id number title url closed owner{... on Organization{login} ... on User{login}}}
        pageInfo{hasNextPage endCursor}
      }
    }
  }'

# Enumerate all issues and PRs; fixed limits do not prove global absence/state.
gh api --paginate "repos/$OWNER/$REPO/issues?state=all&per_page=100" \
  --jq '.[] | select(has("pull_request") | not) | {number,title,state,labels:[.labels[].name],assignees:[.assignees[].login],updated_at,closed_at,html_url}'

# For each epic number in the approved scope (set `EPIC_NUMBER` first),
# reread the native hierarchy. It provides context/progress; it never replaces
# DAG dependencies or Project authority.
gh api --paginate "repos/$OWNER/$REPO/issues/$EPIC_NUMBER/sub_issues?per_page=100" \
  --jq '.[] | {number,id,title,state}'

gh api --paginate "repos/$OWNER/$REPO/pulls?state=all&per_page=100" \
  --jq '.[] | {number,title,state,draft,head:.head.ref,base:.base.ref,merged_at,closed_at,html_url}'

# Campaign claims across all chats/hosts visible on GitHub.
gh api --paginate "repos/$OWNER/$REPO/issues/comments?per_page=100" \
  --jq '.[] | select(.body | contains("<!-- pi-flow-claim:v1")) | {issue_url,html_url,user:.user.login,created_at,updated_at,body}'

# Inventory all remote branches; then classify campaign, legacy, and anomalies.
# Filtering by prefix can hide old/nonconforming WIP and Orca-named branches.
git ls-remote --heads origin

# State of the canonical local checkout (coordination; never a worker workspace).
ROOT=$(git rev-parse --show-toplevel)
git -C "$ROOT" status --short
git -C "$ROOT" branch --show-current
git -C "$ROOT" rev-parse HEAD
```

Then inventory workspaces and terminals with `worktree ps --json` and `terminal list --json`. After resolving the Project and its grant below, follow **6.0.1** to discover the Run, enumerate its Tasks, and only then inspect Dispatches — do not rely on IDs remembered from chat. Record the issue, repository, **real branch**, base, workspace ID, terminal handle, workspace status, and owner. Discovery never creates, removes, archives, reassigns, or closes anything.

When the intent mentions concurrency, multiple chats/agents, or another simultaneous issue, read `references/parallel-execution.md` **before** classifying candidates. This reference is required for concurrent recommendations and execution; do not ask the user for context that Project/issues/claims/PRs/branches/workspaces/DAG can reconstruct.

Project discovery:

1. Ignore Projects `closed=true` unless the user explicitly says they remain authoritative.
2. If exactly one open Project is linked, use its returned `owner.login` and `number`.
3. If multiple open Projects are linked, compare their title/URL and documented repo convention; if authority is still ambiguous, stop and ask which Project owns delivery status.
4. If none is linked, treat this as a Project-adoption gap: for new Flow delivery, stop before creating/pulling issues and propose/create the Project according to Phase 5; for historical issues, `status:*` labels are a temporary read fallback while the user approves migration to a Project. If a linked Project exists but permission prevents reading it, report the permission blocker rather than silently falling back to labels.
5. For the selected Project, resolve all items and the `Status` field before classifying the board:

```bash
PROJECT_OWNER=<owner.login>
PROJECT_NUMBER=<number>
PROJECT_ID=<id returned by discovery>

flow_project_items() {
  local total limit
  total=$(gh project item-list "$PROJECT_NUMBER" --owner "$PROJECT_OWNER" --limit 1 --format json --jq '.totalCount')
  limit=$total
  [ "$limit" -gt 0 ] || limit=1
  # The same response used for classification validates its own `totalCount`.
  gh project item-list "$PROJECT_NUMBER" --owner "$PROJECT_OWNER" --limit "$limit" --format json \
    --jq 'if (.items | length) == .totalCount then . else error("Project item list truncated") end'
}

flow_project_fields() {
  local total limit
  total=$(gh project field-list "$PROJECT_NUMBER" --owner "$PROJECT_OWNER" --limit 1 --format json --jq '.totalCount')
  limit=$total
  [ "$limit" -gt 0 ] || limit=1
  # The same response used to resolve Status/options validates its own `totalCount`.
  gh project field-list "$PROJECT_NUMBER" --owner "$PROJECT_OWNER" --limit "$limit" --format json \
    --jq 'if (.fields | length) == .totalCount then . else error("Project field list truncated") end'
}

flow_project_items
flow_project_fields
# Save the field id for `Status` and the option IDs for Backlog/Ready/In progress/In review/Blocked/Done.
```

Confirm both equalities before using the Project as authority; truncated items or fields block global classification. For a candidate issue/PR, supplement with `gh issue view <N> --json number,title,state,labels,assignees,closedAt,url`, `gh pr view <PR> --json number,url,state,isDraft,headRefName,baseRefName,headRefOid,mergedAt,closedAt,reviewDecision,statusCheckRollup`, and, when needed, `gh pr checks <PR>`.

Local history in `.pi/flow/` may be read **last and only as a hint**; it is never authoritative or reconciled as a source, and its absence never blocks or delays re-entry. Nothing needs to be written there. Record the actual time of the remote read in UTC, not the time remembered from chat.

### 6.0.1 Resume the Run and persisted messages

GitHub persists delivery; Orca persists the Run, its Tasks/Dispatches, and the message inbox. The central chat reconstructs a view of these two systems without an additional file. The native `worktree create --issue` link associates the workspace with the real issue; the Run supervises execution, but does not replace that link or the Project.

1. **Discover without mutation.** After rereading the Project and grant, enumerate Runs; follow documented pagination until conflicting matches can be excluded. For each relevant candidate, read its record and full Tasks (`--brief` truncates the spec and does not prove identity):

```text
ORCA orchestration run-list --json
ORCA orchestration run-show --id <run-id> --json
ORCA orchestration task-list --run <run-id> --json
```

2. **Prove the link.** Cross-check the Project URL, approved repositories/bases, and issue URLs against the Run objective, Task specs, claims, and native workspace links. IDs come from responses; a similar title, age, or idle terminal proves neither identity nor ownership. For identified Tasks, use `orchestration dispatch-show --task <task-id> --json`, then `orchestration worker-show --dispatch <dispatch-id> --json` and `orchestration worker-read --dispatch <dispatch-id> --json`. A Task without a Dispatch has not been proven to have started; preserve and reconcile it without creating a replacement.
3. **Reuse, do not duplicate.** Do not use `run-create` to recover lost context. A missing, inaccessible, or ambiguous Run with existing WIP blocks affected new admissions; preserve workers and report the gap. Do not create another Run/Task/workspace to get around this. Create a Run only for a genuinely new, authorized campaign with no corresponding execution/claim; its `--objective` must cite the Project URL and repo/base mapping, with no secrets or local paths. This aids discovery but never grants authorization. Legacy Runs without this data need a link proven by Tasks/claims, not recreation.
4. **Bind with authority.** If the current terminal already has the correct proven link, keep it. In another terminal, use `run-use` only after proving ownership or explicit handoff and according to the authority accepted by the runtime: `orchestration run-use --id <run-id> --json`. Do not use `--from` or `--takeover-legacy` as a shortcut to take over a current campaign; a concurrent coordinator or unknown authority blocks binding. The campaign Run must be bound (or reconciled) to the **exact coordinator PI**: that owner's mailbox receives the automatic pointer described in 7.4.
5. **Recover pending items before proceeding.** On the bound Run, inspect without consuming:

```text
ORCA orchestration check --peek --json
```

Reconcile pending questions, escalations, and results before admitting new work. Process the full FIFO batch; answer only questions still pending with `orchestration reply --id <message-id> --body <response> --json`, preserving their IDs instead of opening duplicate questions. Verify each result against the issue/Dispatch and resolve authorized terminal release or retention **before acknowledging the exact Delivery**. If peek does not provide an actionable Delivery, obtain it using the documented `check` after inspection; never invent an ack ID or treat peek as consumption. Then return to the event-driven wake in Phase 7.4, without active waiting. On re-entry, `check --peek` is only a safe diagnosis of the existing inbox when automatic wake is unproven.

The chat summary shows the Project, verified Run, active issues/workers, pending questions/blockers, latest reread time, and next safe action. It is a derived view, not another persistent source. An unavailable runtime is not proof of a stopped worker or free slot; actual resumption after restart depends on Orca being able to prove preserved state.

### 6.1 In-memory reconciliation table

The re-entry output is an **in-memory** table derived from what was just read from GitHub and Orca, used for decisions and reporting to the user. There is no canonical state file:

```md
# Flow Orca reconciliation — OWNER/REPO (in memory, derived at read time)

- Authority: Project Status → issue/claim/PR → remote branch → Orca workspace/terminal
- Campaign grant (Project README): mode, base per repo, ceiling, named operations, approval provenance
- Campaign base for this repo: release/2.1@<40-char SHA>
- Approved concurrency: N (ceiling 12); active issue PI workers: N
- Remote read at: 2026-07-09T12:00:00Z

## Reconciled active claims
| Issue | Executor ID | Assignee | Stage | Actual branch@remote SHA | Base | Claim | PR | Orca workspace/terminal | Classification |
|---|---|---|---|---|---|---|---|---|---|
| #123 | pi-... | octocat | in-progress | <actual branch from response>@... | release/2.1 | unique | none | ws-<id> / term-<handle> | active |

## Coordinator checkout
- Branch@SHA: release/2.1@...
- Tree: clean | dirty: <owned paths summarized>

## Anomalies
- none | partial/ambiguous/orphan/stale-candidate/incident-frozen evidence
```

Report only verified facts, never secrets, tokens, hosts, or absolute paths. The table includes **all** known active claims, not only the current chat. Use `worker active` only when the live dispatch proves it; otherwise use `claim active`/`workspace present`. Because the table is derived, recalculate it on every re-entry; it never serves as mutual exclusion. What must survive the chat goes to GitHub: an issue comment, Project Status, or PR.

### 6.2 Classify the reconciled board

| Column | Remote postcondition | Meaning |
|--------|---------------------|---------|
| **backlog** | Project/label backlog | Captured, but **not** ready to pull yet |
| **ready** | Project/label ready; no conflicting claim | Definition of Ready satisfied |
| **in progress** | Coherent Project/label + assignee + `FLOW_EXECUTOR_ID` claim marker + unique real branch; reconcile Orca workspace if present | Visible claim; call implementation active only if the live dispatch is also known |
| **in review** | Open PR with issue head and **base = that repository's chosen base** + coherent Project/label | Awaiting review/checks |
| **blocked** | External dependency recorded on the issue + Project `Blocked`; workspace preserved and no new writer | Awaiting user/third-party action |
| **done** | Corresponding PR with `mergedAt != null` on the chosen base, issue closed, and reread status coherent | Delivered |

A closed issue, PR closed without merge, `worker_done`, or task `completed` does **not** imply done.

### 6.3 Deterministic reconciliation cases

| Remote evidence | Classification and safe action |
|-----------------|-------------------------------|
| `ready` + issue branch already published | Incomplete claim. Check assignee/PR/workspace; if it belongs to the executor and there is no conflict, complete `in-progress`; otherwise report and do not admit. |
| `in-progress` without a remote branch | Broken claim. Stop implementation; reread assignee/marker/PR and the actual `worktree create` result. Complete only if the reconciled `FLOW_EXECUTOR_ID` is the unequivocal owner and there is no divergent work; otherwise mark/report `anomaly`. |
| Unknown `worktree create`/`worker-start` result | Reconcile, never blindly retry: reread `worktree ps`, `terminal list`, and the dispatch before any new call; never create a second workspace for the same issue. |
| Open PR with wrong label/status | PR prevails for the stage; verify head/base, then correct to `in-review`, confirming the postcondition. |
| PR merged + stale issue/status | Verify `mergedAt` and linkage; close the issue if it was not auto-closed, remove stale status, and mark done. |
| PR closed, `mergedAt=null` | Not done. Classify as `blocked`/`anomaly`; decide with the user whether to reopen or create a replacement PR. |
| Issue closed without a merged PR | Not done. Preserve the closure and report the reason/anomaly; reopen/resume only after an explicit decision, but do not set `done` without a merged PR. |
| 2+ branches for the issue or 2+ PRs for the issue | Ambiguous. Do not choose or delete; list URLs/SHAs/owners and ask for a decision/handoff. |
| Multiple assignees or assignee ≠ reconciled owner | Another owner/ambiguous claim. Do not admit; require explicit handoff on GitHub and new reconciliation. |
| Remote branch/claim without an Orca workspace on this host | `reserved-remote`; it may be on another host. Do not release or duplicate it. |
| Orca workspace for an issue without coherent claim/branch/status | `partial-claim` or `orphan`; do not edit, remove, archive, or offer the issue. |
| 2+ workspaces for the same issue/branch, or divergent workspace | `ambiguous`; block those involved and report IDs, branches, and SHAs. |
| Apparently old claim with no observable activity | `stale-candidate`, never free by age. Takeover requires a GitHub-visible handoff/decision and new reconciliation. |
| Legacy reservation/claim using the old deterministic-branch scheme | Still **occupied**. Reconcile explicitly with the user; never recreate, delete, or simulate the old scheme with a second reservation branch/service. |

Never correct an anomaly with force push, destructive reset, silent remote-branch deletion, or workspace removal. After any authorized repair, reread affected sources and only then record the evidence on GitHub; local history remains read-only.

### 6.4 What belongs in each column (DoR / DoD)

Think like a staff engineer, not a label bot.

#### `backlog` — “exists, but is not ready to pull”

It may belong here if **any** of the following is true:

- weak / ambiguous acceptance criteria
- dependency on another issue/decision still open
- XL effort without a split
- missing module context (not enough scouting yet)
- external blocker (access, design, third-party API)
- “maybe later” disguised as a task

**Typical backlog action:** refine, split, link dependencies, **do not** code.

#### `ready` — Definition of Ready

Promote `backlog → ready` only when **all** of the following pass:

- [ ] Clear title + readable summary
- [ ] Testable acceptance criteria (checkboxes)
- [ ] Known area/modules (PROJECT_MAP paths)
- [ ] Priority + effort estimated with evidence
- [ ] Dependencies resolved **or** explicitly accepted
- [ ] Not XL without a split (XL returns to backlog; an optional parent epic may group the children, but never becomes `Ready`)
- [ ] No conflict with an active issue/PR/claim/branch/workspace in the same area
- [ ] No open external dependency (credential, access, human decision, provider); if present, move to `Blocked`, not `Ready`
- [ ] For concurrency: write scopes, exclusive resources, and validation resources are declared and grounded **in the issue body**; any unknown independence forces serialization
- [ ] Existing tests for the affected area identified

**Ready ≠ a commitment to do it now.** Ready = “it can be pulled without embarrassment.”

#### `in progress` — real WIP

- One writer per issue and per workspace; at most twelve issue PI workers active in the campaign
- **Required:** an Orca workspace created for the issue, with the **real** branch read from the response, based on that repository's chosen base
- GitHub status updated **and reread** when the workspace is created / work is injected — not at the end of the day
- A short issue comment with the real branch + intent helps human readers of the board

#### `in review`

- Open PR (not draft, unless agreed) **against the repository's chosen base**
- Local/CI validation run or explicit reason
- **Every PR** receives one independent, read-only, bounded review by `validator` on the final head SHA; an existing `PASS` for that SHA counts and must not be duplicated
- Issue links to the PR; PR has `Closes #N` / `Fixes #N` when it should close on merge
- `status:in-review` label applied **in the same step** as `gh pr create`

#### `blocked`

- External blocker described on the issue with the exact action the user (or third party) must take
- Project is `Blocked`, reread; dependents also leave the queue until the gate clears
- Existing workspace and terminal are preserved; no new writer starts on the issue

#### `done`

- **Required:** corresponding PR with `mergedAt != null` on the chosen base, required checks/review, independent review of the final head SHA, and issue closed
- Do not leave an issue open with the done label, or a merged PR with in-progress status

### 6.5 Autonomous concurrency re-entry in a new chat

Treat these intents as first-class operations:

```text
"what can run together?"
"what can I take without conflicting with what's already running?"
"pick up another issue in parallel"
```

Do not ask for a summary of the previous chat. Do this yourself:

1. resolve the repo from cwd/remote and run **full re-entry** in a new chat or without a baseline (never the single-issue fast path); in an uninterrupted session with a full baseline, apply the campaign delta from 6.0 before each admission;
2. load `references/parallel-execution.md`;
3. reconstruct the table of all Project items, claims, assignees, PRs, remote branches, and Orca workspaces/terminals;
4. read the campaign grant in the Project README and dependencies/scopes in issue bodies, and **derive the DAG in memory** — do not depend on a local file, recreate the backlog, or invent a dependency not declared remotely;
5. identify all visible WIP, including other `FLOW_EXECUTOR_ID`s, hosts, and claims without a local workspace;
6. filter `Ready` nodes by satisfied dependencies, free slots within the ceiling, write scopes, contracts, generators, migrations/lockfiles, and shared validation resources;
7. classify each candidate as `ADMIT`, `SERIALIZE`, `BLOCKED`, or `UNKNOWN`; `UNKNOWN` never enters concurrency;
8. rank all `ADMIT` candidates by the selection order below; layers are explanatory, never barriers;
9. report what is already occupied, why recommendations are independent, planned base/workspace, and evidence that still limits confidence.

An informational question (`what can run?`) does not mutate GitHub or create a workspace. In SUPERVISIONADO, each admission requires OK; in AUTÔNOMO and YOLO, the grant already covers admitting issues in the approved set — announce the issue/executor/base/workspace and repeat the check immediately before the claim. Takeover, destructive cleanup outside `parallel-execution.md` §10, a higher ceiling, or new scope still require fresh approval.

If no candidate is proven independent, say so and recommend the next serial one; never fabricate concurrency to satisfy the request.

### 6.6 How to “watch” the board and DAG (continuous triage)

For every “continue / next / continue the project / what can run together?”:

1. **Read columns and remote evidence** (6.0)
2. **Derive the DAG in memory** from the real issue bodies; it provides order/dependencies and never replaces remote status
3. **Detect anomalies** and fix or report them:
   - `in progress` without a real branch / orphan branch without an issue
   - `in review` without a PR, or a PR with a base different from the repository's approved base
   - `ready` with open dependencies, unrecorded external blocker, or upstream gate not yet merged into the base
   - missing/inaccessible dependency issue, dependency without URL or gate, cycle, or divergence between grant, body, and Project
   - 2+ `in progress` for the same `FLOW_EXECUTOR_ID` or 2 writers in the same workspace
   - claim/branch without workspace on this host (`reserved-remote`, not automatically an error) or workspace without coherent claim (`partial/orphan`)
   - same issue in two workspaces, duplicate agent terminal, or canonical checkout used as a worker workspace
   - active workers above the approved ceiling, or a slot “freed” by timeout/idle instead of proven settlement
   - a stalled P0 issue while P3 is in progress
4. **Calculate nodes executable now**: remote status `ready`, dependencies satisfied, no prior claim, no open external blocker, and no path/contract/resource hazard incompatible with **any** reconciled WIP
5. **Fill free slots** with the best candidates (not just the lowest issue number), respecting the ceiling of twelve
6. **Ask for OK** only when the mode or nature of the action requires it
7. Admit only then

Selection order:

1. Unblock `in review` if merge/review fix is the bottleneck and authorized
2. Continue existing campaign WIP before opening a new front
3. Consider every ready issue whose explicit gates are satisfied. Apply the collision matrix against live work and each newly selected issue. Skip a conflict and consider the next candidate; never wait for an entire layer to finish.
4. Rank eligible work P0 → P1 → P2 → P3. Within a priority, prefer the issue that immediately releases more blocked work (count only dependents whose other gates are satisfied), then smaller effort S → M → L, then full issue URL. On completion, re-read evidence and refill within the grant, free RAM and twelve-slot ceiling. Example: A and B start; C needs only A. When A merges and its gate passes, C can start while B continues if their writes and resources are independent.
5. If **nothing** is executable: update/refine the plan or promote backlog items that pass DoR — **do not** code directly from raw backlog

Affinity grouping is a hypothesis, not permission. Apply the `ADMIT | SERIALIZE | BLOCKED | UNKNOWN` matrix in `references/parallel-execution.md`; even candidates in the same group remain serial without proven independence.

```md
## Board read — OWNER/REPO
| Status | Issues |
|--------|--------|
| in progress | #… (workers ativos: N/12) |
| in review | #… (+ PR links) |
| blocked | #… (+ user action) |
| ready | #… |
| backlog | #… (top) |

Anomalies: ...
Next admissions: #<N>, #<M> — why: ...
Base per repo: OWNER/REPO → `release/2.1`
Workspace plan: Orca creates the branch; the real branch comes from the response
```

---

## Internal Execution Order bridge

**GitHub owns delivery**: issue, ACs, dependencies, Status, claim, and PR. This skill operates that remote state and the Orca surface (workspace, real branch, terminal); it does not maintain a local delivery plan. When the selected task contains `## Internal Execution Order`, preserve the section and readiness/progress artifacts `.pi/build/TILL-DO_<task-id>.md` and `.pi/build/TODO_<task-id>.md` only inside the issue's Orca workspace — never in the coordinator's canonical checkout — and in the resume handoff. They remain transient local task state: never convert them into Flow/GitHub/Orca state, issue, branch, workspace, claim, derived-DAG node, Orca Task/dispatch, commit, checkpoint, or concurrent-worker authorization, and do not include them in the commit unless the task explicitly requires it. They also never become delivery authority: if TILL-DO/TODO diverges from the issue, GitHub wins. A blocked TILL-DO does not create TODO or permit source mutation.
