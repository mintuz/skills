# Scale verification

Run every required check, then add checks in proportion to what a wrong result would cost.

1. State the accepted behaviour and the guarantees that must survive. Required checks are part of the job: never skip a check that repository rules, the user or the contract require in order to save effort.
2. Add further checks by risk and reversibility. One-way doors, shared contracts, data loss and a wide blast radius earn more; reversible, low-stakes steps earn fewer. Add a check only when its result could change a decision. Rigour is gates and artifacts, not trying harder.
3. Run the required and risk-relevant checks once the change is ready. Name each optional check you skip and why.
4. When a new failure or uncertainty appears, repeat or broaden the checks it warrants: rerun the failing check against the base, and widen to other consumers of anything shared. Do not dismiss a failure as flaky without evidence. If the uncertainty stays, report the remaining gap.

Distinct from: [prove-it-works](prove-it-works.md) (claiming a specific result works), [never-weaken-a-check](never-weaken-a-check.md) (a gate fails), [gaps-are-not-passes](gaps-are-not-passes.md) (a check did not run or complete), [test-behavior-not-implementation](test-behavior-not-implementation.md) (writing or reviewing a test's assertions).

Done: required checks ran; each extra check could change a decision; skipped optional checks are named; after any new failure or uncertainty, checks were repeated or broadened, or the remaining gap is reported. Saving effort never silently lowers the agreed standard.
