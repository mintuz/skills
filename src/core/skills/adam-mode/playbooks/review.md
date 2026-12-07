# Review

A deep review of a PR, branch or diff. This playbook is read-only. Change code only after the user approves the findings, then continue with Implement.

1. **Fix the evidence set.** Fetch the PR, check out its branch and read its spec or issue. Done when the diff, the spec and the base revision are named.
2. **Load the skills.** Load `yagni`, `reducer`, `blast-radius` and the domain skills for the changed files. When a spec exists, also load `acceptance-review`.
3. **Load the review principles.** Load [attack-the-premise](../../principles/references/attack-the-premise.md), [derive-from-one-owner](../../principles/references/derive-from-one-owner.md), [earn-every-element](../../principles/references/earn-every-element.md), [foundational-thinking](../../principles/references/foundational-thinking.md), [gaps-are-not-passes](../../principles/references/gaps-are-not-passes.md), [keep-the-core-pure](../../principles/references/keep-the-core-pure.md) and [never-weaken-a-check](../../principles/references/never-weaken-a-check.md). Write each name in the plan; a count such as "the seven principles" does not name them. Add other principles when the diff needs them.
4. **Run `lens-review`.** Route the diff through `lens-review` with the matched domain skills, `yagni` and `reducer` in its roster instead of spawning ad-hoc parallel lenses. Done when `lens-review` returns verified findings and every changed file has coverage or an explicit Not covered entry.
5. **Check scope against the base revision.** List each feature that the spec does not ask for. Run `scripts/scope-diff.sh <base>`, as Scope in the SKILL.md describes, and read the diff for each other behaviour that it removes or weakens. Report each removal as a removal without approval, unless the spec or the user approves it.
6. **Map the blast radius.** Name the callers, state and user journeys that the change can break, and the check that proves each one safe.
7. **Get a second opinion.** Run `double-check` on the findings. Remove each finding that it disproves. Mark each disagreement.
8. **Report.** Give the verdict first. Group the findings in this order: bugs, scope, complexity, then minor points. For each finding, give the file and line, the evidence, the principle and the simplest fix. Add a diagram of the blast radius.
