---
name: flow-orca
description: "Coordinate GitHub Projects, issue campaigns and Orca PI handoffs, re-entry, settlement and finished sub-PI workspace cleanup."
---

# Flow Orca

Read the applicable references before action. Paths below are relative to this skill root. Never infer authorization from a board or worker report.

- Child events, integration, authorized resume or cleanup requests (including “limpa os sub-PIs”, “tira esses workers da lateral”): run `references/parallel-execution.md` §10, the sole PI-Orca lifecycle contract, this turn.
- Standalone handoff or child event: `references/standalone.md`. Do not invent a campaign.
- For every campaign use the repository's root `AGENTS.md` for stable context, the Project README for the grant and a link, and issue bodies for independent work. Never copy private context to a public repository. Priority is urgency, effort is size, neither is a dependency. Refill available slots on each settlement without a batch barrier.
- New backlog or grant: `references/intake.md` (phases 0–5). Approval precedes publication.
- Existing campaign, re-entry or readiness: `references/reentry.md` (phase 6). Read current GitHub and Orca evidence, not a local schedule.
- Dispatch, implementation, integration and reports: `references/delivery.md` (phases 7–10).
- Before concurrency, dispatch or settlement read `references/parallel-execution.md`, including section 10 before reclamation. Default to `fallback/child` with `medium` thinking (normal `refuseless/deepseek-v4.1-flash-1214` → `openai/gpt-6.1-terra`) unless the user specifies otherwise; confirm the actual selection before dispatch.
