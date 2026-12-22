# heartbeat evaluation

Behavioural scenarios plus invocation and exclusion checks. Treatment reads the live source skill. The skill is new, so the no-skill baseline is the RED record. The trigger fixture adds `host-lock` and `babysit` as companions, so selection must discriminate between them. Scenario-only evaluation does not establish operational or cross-harness replay.

The bundled check script (`src/core/skills/heartbeat/scripts/heartbeat.py`) has deterministic tests in `scripts/heartbeat.test.mjs`. Run them from the repository root:

```bash
node --test scripts/heartbeat.test.mjs
```
