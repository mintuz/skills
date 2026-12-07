# Never weaken a check

When a gate fails, fix the work, not the gate.

1. Treat the failure as evidence about the work until shown otherwise. Do not edit expected values to match current output, widen a tolerance or threshold, skip, quarantine, retry until green or suppress a rule merely to pass.
2. Change a check only for one of two reasons, and cite it: the expected behaviour genuinely changed (name the issue, specification or decision), or the check itself is defective (show the defect, such as a wrong oracle or a dependence on unrelated state).
3. Make that change in its own change, separate from the work it judges, with the reason recorded. A wrong gate is fixed, not routed around.
4. Leave other failing gates as they are. A contract change justifies updating the checks for that contract, not loosening unrelated ones in the same change.

Distinct from: [scale-verification](scale-verification.md) (choosing which checks to run), [fix-the-bar-first](fix-the-bar-first.md) (fixing selection criteria before comparing candidates), [gaps-are-not-passes](gaps-are-not-passes.md) (a check did not run or complete), [fix-root-causes](fix-root-causes.md) (repairing the defect a failure reveals).

Done: the gate is unchanged, or the change cites the new contract or the defect and lands in its own change.
