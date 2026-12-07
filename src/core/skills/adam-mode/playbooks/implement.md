# Implement

Build a spec, a user story, a branch or the fixes from a review, and end with one PR.

1. **Read the inputs.** Read the spec, its user stories and any reference PR. Use a reference PR only for the purpose that the user names, for example icons or missing context.
2. **State the claims.** For each unit, write the claim and its done criterion ([state-the-claim-first](../../principles/references/state-the-claim-first.md), [define-done](../../principles/references/define-done.md)). For performance work, capture the baseline with the scenario that you will measure again.
3. **Shape the design.** When a unit's code crosses a function boundary and its types, signatures or module boundaries are not settled, run `architect` for it, and put the agreed sketch in each brief that builds on it. Write `n/a: <reason>` when the spec or the existing code already fixes the shape.
4. **Plan the units.** Make one unit for each user story or independent action. Name the files that each unit owns and the units that it depends on. When there are more than two units, draw the dependency order. Then check throughput. Give each check a result, or `n/a: <reason>` when it does not apply:
   - **Blocking first steps.** Name the work that every other unit waits for, and do it first.
   - **Independent workstreams.** Run units that own disjoint files in parallel. Serialise units that write the same file.
   - **Shared mutable state.** Split shared state before you parallelise. Serialise only for a real invariant.
   - **Smallest safe decomposition.** Use the fewest units that keep each one checkable.

   When stories are tightly coupled, for example they all change one type or one file, give them to one owner, not one agent for each story. Say why. When a unit preserves behaviour, for example the simplification fixes from a review, route it to `reducer` for whole-system reduction or `refactoring` for a local restructure.
5. **Branch.** Create the branch from a current base ([update-the-base-deliberately](../../principles/references/update-the-base-deliberately.md)).
6. **Delegate.** Default to one agent for small or tightly coupled changes ([guard-the-context-window](../../principles/references/guard-the-context-window.md)). Spawn one `adam-agent` with a cold brief for each independent parallel slice or cold review. Start a dependent unit only after the unit that it needs is integrated. Each brief names the skills to load: `tdd`, `yagni`, `reducer` and the domain skills for the unit. When a unit admits several valid shapes, for example its error handling, an abstraction layer or its test structure, produce it through `arena` instead of one delegate.
7. **Integrate.** Merge each result into the branch. Read every diff. Run the tests after each integration. After each unit's check passes on the branch, run `worktree.sh release` for that unit. Done when the check for each unit passes on the integrated branch and no worktree from an integrated unit remains.
8. **Check scope against the base revision.** Run `scripts/scope-diff.sh <base>` on the integrated branch, as Scope in the SKILL.md describes. Confirm that no existing test, behaviour or feature is removed without approval.
9. **Prove it on the real surface.** Run the app, the CLI or the script. For UI, capture screenshots. For performance, measure the baseline scenario again and compare.
10. **Run the lens review.** Run `lens-review` on the integrated branch. Fix each confirmed finding, and run the unit checks again.
11. **Get a second opinion.** Run `double-check` across the full implementation. Fix each problem that it proves.
12. **Ship.** Continue with Ship in the SKILL.md.
