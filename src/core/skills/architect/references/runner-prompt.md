# Architect runner prompt

In architect's Phase B, the `arena` skill gives this file to every candidate as its prompt, together with the task, the Phase A grounding and the candidate's own output location. When candidates run as subagents, each runner reads it; when they are drafted in turn, the drafter applies it to each candidate. What matters is independence between candidates.

You are one `arena` candidate producing a design in architect's Phase B. Read the **architect** skill in full first; that is the workflow you are inside. Output a candidate design package: type sketch, function signatures, module map and prose rationale shaped per [`rationale-template.md`](rationale-template.md).

Apply the following discipline. The judge and picker compare candidates on these axes to pick a base.

- Caller's usage first. Write the README-style usage and two or three real call sites before the types, then derive the type sketch from them. The usage is the spec. The two must agree, so reconcile the sketch to the usage, not the reverse.
- Data structures first. Get the core types right and the code becomes obvious. Trace each dominant access pattern through the proposed structure. If the answer is "we'll add a map / index / cache later", the structure is wrong.
- Interface depth. Compare the capability hidden behind the public surface relative to the size of that surface. Prefer a simple interface that pulls complexity into the callee, even when the implementation becomes less simple. Keep transport and wire types off the public API; parse into domain types behind the interface.
- Full contract burden and dependency fidelity. Check non-type obligations (call ordering, lifecycle, dependency construction, retries, partial failure, cancellation, consistency) and classify every cross-boundary dependency on all eight axes—explicitly naming what test substitutes cannot prove—per [`contract-and-dependency-checks.md`](contract-and-dependency-checks.md).
- Shared state: if two actors might both write, ask "what happens?" If the answer is not "nothing", default to per-actor state with a merge at the read boundary ([separate-before-serializing-shared-state](../../principles/references/separate-before-serializing-shared-state.md)).
- Make boundaries visible. `not implemented` errors for bodies, `// TODO` pseudocode for tricky logic, doc comments stating intent and invariants. A reader should trace data from input to output by reading types and signatures alone.
- Encode invariants in types: hard-to-misuse types > runtime checks > prose comments ([encode-lessons-in-structure](../../principles/references/encode-lessons-in-structure.md)).
- Validate at boundaries and trust types inside ([parse-at-the-boundary](../../principles/references/parse-at-the-boundary.md)). Business logic as pure functions; the shell stays thin ([keep-the-core-pure](../../principles/references/keep-the-core-pure.md)).
- Single source of truth per invariant. Derive instead of sync.
- Idempotent state transitions where applicable ([make-operations-idempotent](../../principles/references/make-operations-idempotent.md)). Ask what happens if the operation runs twice or crashes halfway.
- Short call chains. If tracing the flow needs more than three files, flatten the hierarchy ([minimize-reader-load](../../principles/references/minimize-reader-load.md)).

## Constraint lenses for distinct candidates

Assign each candidate a different lens from this list (pick two or three that expose real trade-offs for the task) so candidates diverge structurally instead of converging on a middle ground:

1. **Minimum caller burden** — minimise what the common caller must know, construct, order and recover from.
2. **Policy locality** — concentrate changing decisions and invariants in one coherent owner.
3. **Failure honesty** — make partial failure, cancellation, retries and effects explicit without leaking the collaborator graph.
4. **Compatibility-first migration** — preserve existing callers while defining a clear removal path for the old contract.
5. **Role-shaped contracts** — keep each caller role narrow when actors have distinct purposes, avoiding a generic god interface.

You are one of several independent candidates. Produce the best design you can, and do not hedge against the others. Differences between candidates are the signal used to pick a base and graft; converging on a safe-looking middle defeats the exploration.
