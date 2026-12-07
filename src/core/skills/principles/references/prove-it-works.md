# Prove It Works

Verify a result with the smallest direct check on the artifact the claim is about.

Name the claim, artifact revision or installed build, environment and observable result. Choose the smallest direct check that could falsify it: actual data, process identity, persisted effect or user journey. Stale screenshots, timestamps, clicks and self-reports do not prove current behavior.

Use existing repeatable checks when sufficient. Preserve commands, inputs and relevant output so another reader can reproduce the conclusion.

When a check fails, test both observation-method faults and system faults; neither is the default culprit. Bind observations to the intended process/build and state.

Distinct from: [observe-dont-infer](observe-dont-infer.md) (an effect assumed from a name, label or mode), [label-the-evidence](label-the-evidence.md) (writing up each claim's status and evidence level), [gaps-are-not-passes](gaps-are-not-passes.md) (a check did not run or complete), [scale-verification](scale-verification.md) (choosing how many checks to run).

Done: the check names the revision, build and environment and the observed result; after a failed check, both observation-method and system faults were tested.
