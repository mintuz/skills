# GitHub commands for babysit

| Operation | Command |
| --- | --- |
| Access | `gh auth status` |
| Find the open PR | `gh pr list --head <branch> --state open --json number,url,baseRefName,headRefOid` |
| Previously merged PR | `gh pr list --head <branch> --state merged --json number,url,mergedAt` |
| Create the PR | `gh pr create --base <base> --head <branch> --title <title> --body-file <file>` |
| Merge methods | `gh repo view --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed` |
| Labels | List: `gh label list`. Apply: `gh pr edit <n> --add-label <label>` |
| Arm the merge | `gh pr merge <n> --auto --<method>`. If the repository refuses auto-merge, merge from the loop at green: `gh pr merge <n> --<method> --match-head-commit <sha>` |
| Check status | `gh pr checks <n> --json name,state,bucket`. First confirm that `headRefOid` equals the head SHA. |
| PR state | `gh pr view <n> --json state,headRefOid,mergeable,mergeStateStatus,mergeCommit`. Conflict: `mergeable` is `CONFLICTING`. Behind: `mergeStateStatus` is `BEHIND`. |
| Failing log | `gh run list --branch <branch> --commit <sha>` gives the run ID. Then `gh run view <run-id> --log-failed`. |
| Re-run | `gh run rerun <run-id> --failed` |
| Stacked PRs | `gh pr list --base <branch>` |
| PR details | `gh pr view <n> --json title,body,baseRefName,headRefOid` |
| PR diff | `gh pr diff <n>` |
| Comment on the PR | `gh pr comment <n> --body-file <file>` |

## SHA-pinned JSON poll snippet

Use this structured query in the watcher to verify `headRefOid` and read `statusCheckRollup` in one call without parsing human-readable text:

```bash
EXPECTED_SHA="$(git rev-parse HEAD)"
gh pr view <n> --json state,headRefOid,mergeable,mergeStateStatus,statusCheckRollup |
  jq --arg sha "$EXPECTED_SHA" '{
    state,
    headMatches: (.headRefOid == $sha),
    headRefOid,
    mergeable,
    mergeStateStatus,
    checks: [
      .statusCheckRollup[] | {
        name: (.name // .context),
        status: (.status // .state),
        conclusion: (.conclusion // null)
      }
    ]
  }'
```

Reject any poll result where `headMatches` is `false` (stale or superseded checks) and re-sync `EXPECTED_SHA` after every push.
