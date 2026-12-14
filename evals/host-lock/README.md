# host-lock evaluation

Behavioural scenarios plus invocation and exclusion checks. Treatment reads the live source skill. The skill is new, so the no-skill baseline is the RED record. Trigger fixtures are disposable copies refreshed by the repository runner. Scenario-only evaluation does not establish operational or cross-harness replay.

Behavioural prompts run in `workspace/`; trigger discovery runs in `trigger-workspace/`; rubric grading runs in `grading-workspace/` to keep grading isolated from generated skill copies. `results.json`, verbose logs and generated fixtures are gitignored.

The bundled lock wrapper (`src/core/skills/host-lock/scripts/host-lock.sh`) has deterministic tests in `scripts/host-lock.test.mjs`. Run them from the repository root:

```bash
node --test scripts/host-lock.test.mjs
```
