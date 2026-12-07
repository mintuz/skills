# Update the Base Deliberately

Treat the base as a fact to inspect and a change to authorise, never a reflex.

1. Before changing anything, inspect the actual base and any unrelated work: current revision, divergence from the intended base, dirty or untracked files, and who else depends on the branch.
2. Preserve dirty or shared state. Never stash, reset or rebase as an automatic step; do these only on an explicit request. Ordinary commits the task already authorises are unaffected. When a dirty or shared checkout would interfere, use an isolated checkout or worktree from the chosen base instead.
3. Update the base only as a deliberate, scoped action that a request explicitly covers, never as an automatic first step of other work.

Distinct from: [preserve-unrelated-work](preserve-unrelated-work.md) (a diff or git action touches anything outside the request), [capture-the-baseline](capture-the-baseline.md) (recording pre-change evidence), [refresh-before-resuming](refresh-before-resuming.md) (resuming work or acting on a recorded status), [sequence-verifiable-units](sequence-verifiable-units.md) (ordering dependent changes).

Done: any base change was deliberate and scoped; dirty, untracked and shared state is preserved.
