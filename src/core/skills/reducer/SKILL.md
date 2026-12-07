---
name: reducer
description: WHEN reducing whole-system complexity—branches, state, dependencies, layers, or moving parts—in an existing system or feature; NOT for functionality cuts or unproven rewrites; derives the minimum mechanism from first principles and proves behavior and guarantees are conserved.
---

# Reducer

Conserve behaviour. Minimise mechanism.

## Conservation law

- Preserve every supported behaviour and non-functional guarantee in scope: outputs, side effects, errors, ordering, persistence, integrations, authorisation, security, privacy, reliability, resource budgets, and compatibility ([preserve-unrelated-work](../principles/references/preserve-unrelated-work.md)).
- Treat a proposal to remove supported behaviour as a scope change, not a reduction. Delete supported behaviour only after a recorded owner decision withdraws it. Report the withdrawal separately from mechanism reduction ([stay-in-scope](../principles/references/stay-in-scope.md)).
- Derive the target from domain truths and external constraints, not the current implementation ([redesign-from-first-principles](../principles/references/redesign-from-first-principles.md)).
- Measure the whole system. Moving a branch, dependency, state transition, or failure mode across a boundary is not a reduction ([subtract-before-you-add](../principles/references/subtract-before-you-add.md)).
- Keep essential complexity visible. Optimise complete change, request, and failure paths for maintainers and operators ([minimize-reader-load](../principles/references/minimize-reader-load.md)).
- Prefer subtraction and collapse. Treat cyclomatic complexity and line count as signals, not objectives.

## 1. Contract

State the scope, outcome, and mode. Diagnosis produces a design without edits; implementation changes the system in reversible slices.

Inventory entry points, callers, tests, state, integrations, configuration, operations, and relevant decisions. Create a behaviour ledger:

| Behaviour or guarantee | Trigger | Outcome and side effects | Boundary | Oracle or gap |
|-----------------------|---------|--------------------------|----------|---------------|

Include errors, edge cases, ordering, concurrency, retries, migration, compatibility, and applicable non-functional guarantees. Diagnosis records missing oracles as proof obligations. Before product edits, implementation captures affected gaps with characterisation tests or stable pre-change evidence such as fixtures, snapshots, traces, or recorded input/output pairs ([capture-the-baseline](../principles/references/capture-the-baseline.md)).

**Complete when:** every in-scope behaviour and boundary has preservation evidence or an explicit proof gap, and the allowed change surface is clear.

## 2. Baseline the whole mechanism

Trace every behaviour end to end:

| Mechanism | Behaviour served | Owner | Complexity cost | Essential constraint | Evidence | Disposition |
|-----------|-----------------|-------|-----------------|----------------------|----------|-------------|

Count applicable dimensions with the same scope and method before and after:

- **Control:** aggregate and maximum cyclomatic complexity, conditions, error, retry, fallback, and ordering paths.
- **State and time:** states, transitions, mutable owners, caches, queues, tasks, callbacks, locks, synchronisation points, lifecycle phases. Count a state space by the combinations its representation admits across all its fields, not by the number of fields. Separate the admitted combinations from the valid and reachable ones. Name the invariant that excludes the rest.
- **Structure:** modules, types, layers, hops, internal and external dependencies, cycles, adapters, representations.
- **Variability and operations:** flags, modes, configuration, extension points, deployables, jobs, migrations, monitors, failure and recovery paths.

Record a dimension the evidence shows is absent as 0, not as a proof gap; mark `N/A` only dimensions irrelevant to the change. Include tests and operational machinery when they impose ongoing cost; exclude generated artifacts unless their source or runtime mechanism changes. A smaller function or diff is not evidence unless the complete mechanism shrinks.

**Complete when:** every mechanism on an in-scope behaviour path is accounted for, every listed dimension is counted with the same scope and method or marked `N/A`, and the baseline shows where complexity is created, transferred, and paid.

## 3. Derive the minimum

Ignore the current decomposition and answer from first principles:

1. Which outcomes and guarantees must exist?
2. Which domain facts and decisions are irreducible?
3. Which external boundaries are fixed, and who must own state?
4. What is the shortest coherent path from trigger to outcome?

Sketch the minimum mechanism. Name the constraint that requires each remaining part, then compare it with the baseline. Seek leverage in this order:

1. Delete unsupported paths, options, flags, configuration, fallbacks, and speculative machinery ([foundational-thinking](../principles/references/foundational-thinking.md)).
2. Unify duplicated policy, representation, state, and ownership ([derive-from-one-owner](../principles/references/derive-from-one-owner.md)).
3. Shrink decision and state spaces; prefer complete declarative rules or straight-line operations ([model-the-domain](../principles/references/model-the-domain.md), [narrow-state-lifetime](../principles/references/narrow-state-lifetime.md)).
4. Flatten pass-through layers, translation chains, coordination, and temporal hops ([minimize-reader-load](../principles/references/minimize-reader-load.md)).
5. Replace custom machinery with a stable primitive only when total ownership and operational cost fall ([reuse-before-building](../principles/references/reuse-before-building.md)).

Reject changes that merely rename, split, wrap, relocate, or conceal complexity, and local simplifications that increase coupling, coordination, comprehension cost, change cost, or failure modes elsewhere. Moving a policy or a decision out of its single owner is redistribution, not deletion. Before you delete a bound, limit, timeout, or back-pressure control, prove that another control still enforces the guarantee it serves. Without that proof, treat the guarantee as withdrawn. Name the exposed failure path in concrete terms, such as resource exhaustion or silent loss. Record it and any replacement control alongside the counts.

**Complete when:** every target mechanism has a named behavioural or external reason and the expected whole-system reduction is explicit.

## 4. Select a slice

Rank candidates by `mechanism removed × confidence ÷ blast radius`; use the smaller blast radius to break ties. Choose the smallest reversible slice that removes one complete mechanism. Record:

- the mechanism and affected behaviours;
- their passing oracles and affected callers, data, integrations, and operations;
- the expected before/after delta, stated for each stage when the slice lands in stages;
- migration, rollback, and verification needs.

Apply the gap rule: diagnosis may carry proof gaps; implementation remains diagnosis until every behaviour and guarantee the slice can affect has a passing preservation oracle. Keep a compatibility shim only for a live boundary. Assign the migration that closes the shim to the caller or integration owner, assign the shim's deletion to the component owner, and record one measurable removal condition ([migrate-callers-then-delete-legacy-apis](../principles/references/migrate-callers-then-delete-legacy-apis.md)).

Diagnosis now reports the proposal. Implementation continues to Step 5.

**Complete when:** the slice is reversible, satisfies the gap rule, has executable proof obligations, and removes rather than redistributes mechanism.

## 5. Reduce and prove

For each authorised implementation slice:

1. Record the exact pre-slice state and confirm every affected oracle passes ([capture-the-baseline](../principles/references/capture-the-baseline.md)).
2. Make the smallest coherent change.
3. Preserve behaviour-facing tests; change only assertions tied to discarded implementation structure, without weakening behavioural coverage ([never-weaken-a-check](../principles/references/never-weaken-a-check.md)).
4. Run focused checks immediately, then the broader relevant suite.
5. Re-read the complete path, then remove superseded code, adapters, flags, states, dependencies, configuration, and tests or documentation for removed internals.
6. Apply the **behaviour gate**: re-run affected oracles and the relevant full test, type, build, lint, integration, and operational checks; compare outcomes, side effects, errors, ordering, boundaries, and constraints; exercise boundary conditions implied by every removed decision or state.
7. Apply the **mechanism gate**: recount the baseline dimensions, map every new mechanism to the old one it replaces, and inspect callers and downstream owners for exported decisions, state, coordination, change cost, or failure handling.

If evidence fails or another affected behaviour appears, stop. Derive its oracle only from the recorded pre-slice state or independent pre-change evidence; restore only this slice's edits when necessary. Never characterise modified behaviour as the baseline.

Apply both gates at every stage of a staged slice, including after you remove a shim. A slice passes only when both gates pass and total in-scope mechanism falls. Treat a net-neutral or displaced result as unfinished. Repeat only after the current slice passes ([sequence-verifiable-units](../principles/references/sequence-verifiable-units.md)).

**Complete when:** all behaviour-ledger entries are preserved, the old mechanism is gone, the before/after ledger proves a net reduction, and every temporary bridge has an owner and removal condition.

## Report

For implementation, lead with the conserved behaviour and removed mechanism:

| Dimension | Before | After | Evidence |
|-----------|--------|-------|----------|

List every baseline dimension, including explicit `N/A` rows, and state whether the target adds any owner or representation. List verification results and essential complexity retained. Report proof gaps, compatibility shims, and follow-up slices with owners and closure or removal conditions ([gaps-are-not-passes](../principles/references/gaps-are-not-passes.md)). For diagnosis, report ranked slices, proof obligations, and blockers; claim neither realised reduction nor equivalence ([label-the-evidence](../principles/references/label-the-evidence.md)). Give every slice you name, including a rejected proposal's replacement and a slice deferred behind missing oracles, its expected whole-system before/after mechanism delta and its slice-local rollback boundary. State each delta as before and after counts per dimension; never defer the count to later work. Report a behaviour withdrawal only as a prerequisite decision; never design or schedule it.
