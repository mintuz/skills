---
name: heartbeat
description: "WHEN a coordinator runs background agents or long lock-queued jobs in one session and must detect and repair stalled agents, lost lock runs, orphaned lock holders or stale wait loops, or the owner asks whether anything is stuck; NOT for one foreground task, watching one PR's CI (babysit), serialising heavy commands (host-lock) or usage-limit headroom (graph-engineering); runs a read-only deterministic check on an interval, nudges stalled agents with measured evidence, and has the coordinator repair only this session's processes after it confirms ownership."
---

# Heartbeat

Keep a multi-agent session moving without the owner having to ask "is anything stuck?". A script does the mechanical checks at no token cost. An agent acts only on what the script reports. The script never signals a process: a heuristic cannot prove that a process belongs to this session and has finished its work. Remove known faults at their source instead: host-lock stops the leftovers of a finished command, and the worker contract below makes every wait end with its job.

**Prerequisite:** when workers queue heavy jobs, they use `core:host-lock`. The script reads host-lock's lock files directly. This skill watches liveness. `graph-engineering`'s heartbeat brief watches usage headroom. A run can use both.

Run the script as `python3 -I <absolute path of this folder>/scripts/heartbeat.py <check|watch> <config.json>`. Run it with no arguments to see its usage and every finding code.

## 1. Give every worker the liveness contract

Put these rules in every lead and worker brief before you start the heartbeat:

- Append one timestamped line to your own progress log for each step. Write a `Problem:` line when you are blocked.
- End each hold log with `exit=<code>`. On exit 75, requeue the hold at once and write a progress line. A run lost to exit 75 looks exactly like a silent agent.
- Do not start a watchdog subshell inside a hold. A `( sleep N; kill … ) &` child inherits the lock descriptor and can keep the lock held after the job ends. For a time limit, pass `--max-hold SECONDS` to `host-lock.sh run`: at the cap, host-lock stops the command's whole process group, so no timer child is left holding the lock.
- End every `until` wait loop when its job is gone, for example `until grep -q DONE "$log" || ! kill -0 "$pid"; do sleep 5; done`.
- Send reports to your parent agent, even when the heartbeat sent the nudge.

## 2. Write the config

Put `heartbeat.json` in the session scratchpad. Glob paths are relative to the config folder.

```json
{
  "session_marker": "/abs/path/of/this/session/scratchpad",
  "lock": "heavy",
  "stall_minutes": 60,
  "hold_minutes": 45,
  "stale_wait_hours": 6,
  "disk_gib": 20,
  "repeat_minutes": 45,
  "units": {
    "spec-005": {
      "logs": ["progress/lead-005.log", "progress/story-005-*.log"],
      "lock_owners": ["claude/lead-005", "claude/story-005-*"],
      "hold_logs": ["results/005/**/hold-*.log"],
      "nudge": "<agent id of the worker>, cc <agent id of its lead>"
    }
  }
}
```

- `lock_owners` entries match a host-lock owner exactly, or as a glob such as `claude/story-005-*`. Make each pattern specific to this session. An `ORPHANLOCK` line says whether the orphaned hold's owner matches.
- `session_marker` identifies this session's processes. The script reports only shell `until … ; do` loops whose command contains it.
- Set `stale_wait_hours` above the longest `--wait` plus the hold cap, `stall_minutes` above the longest normal gap between progress lines, and `hold_minutes` near the hold cap.
- Record the config path in the shared ledger, so that a compacted or resumed coordinator can find it.

Run `check` once. Resolve every `CONFIG` line before you go on.

## 3. Start the heartbeat

Spawn one light background agent with this brief. Copy it word for word and fill in only the `<…>` placeholders: a paraphrase drops its prohibitions. If the harness cannot run a background agent, the coordinator runs the same loop between its own steps.

```text
You are the liveness heartbeat for <session>. You never build, test, review or decide.
First read sections 4 and 5 of <absolute path of this SKILL.md>: they define each finding and
your action for it.
Loop: run `python3 -I <skill>/scripts/heartbeat.py watch <config> --max-minutes 0` in the
background where the harness notifies on exit. Otherwise run it in the foreground with
--max-minutes below the tool timeout, and run it again on QUIET. On findings, act on each line as
section 4 says, append the UTC time, the finding and what you did to heartbeat.log next to the
config, then run watch again.
You may: run the script, read logs, list processes and lsof, and message agents.
You must not: run host-lock run, xcodebuild, simctl or builds; kill or signal processes; edit the
repository, the lock files or another agent's files; answer product or scope questions.
```

Tell the owner that the heartbeat runs: list each finding below with its condition and its action, and give the path of `status.log`.

## 4. Act on each finding

`watch` runs a pass every 600 seconds and returns only when a pass has a finding. With `--max-minutes 0` it never returns `QUIET`, so the agent spends no tokens while nothing is wrong. `watch` reports a finding again only after `repeat_minutes`. Each line ends with `[report N]`.

| Finding | Condition | Action |
|---|---|---|
| `LOSTRUN <unit>` | A hold log ended with exit 75 after the unit's last progress line, and the unit has no running or queued lock job. | Nudge the worker: quote the hold log path, exit 75 and the last progress time. Tell it to requeue that hold through `host-lock.sh run` now, write a progress line and report to its parent. Nudge at most twice, then escalate to the coordinator. |
| `STALL <unit>` | The unit's newest progress line is older than `stall_minutes`, and the unit has no running or queued lock job. | Read the last lines of the unit's progress log. Nudge the worker with that state and its next step. If the worker has ended its turn with work left, the coordinator resumes it from its own next steps. Nudge at most twice, then escalate to the coordinator. |
| `LONGHOLD` | The live holder has held the lock longer than `hold_minutes`. | Measure the hold as in section 5. If the log grows, do nothing. If it has not grown for 15 minutes, escalate with the measurements. |
| `ORPHANLOCK` | The recorded holder is dead (or its pid now names a newer process), and another process still holds the lock file. The line says whether the hold is this session's. | Escalate to the coordinator at once with the pid, its command and the `lsof` output for the hold file. |
| `STALEWAIT` | A shell `until … ; do` loop whose command contains `session_marker` is older than `stale_wait_hours`. | Escalate to the coordinator with the pid, its age and its command. |
| `DISK`, `LOAD` | Free disk is below `disk_gib`, or the 1-minute load is above `load_per_cpu` × cpus. | Escalate with the figure. |

Nudge a worker at most twice for the same finding. When the finding comes back as `[report 3]`, do not nudge again: escalate to the coordinator with both earlier nudges. Every nudge and escalation quotes measured evidence and states one next action. Escalate any question that needs a decision to the coordinator.

## 5. Measure before you call anything stuck

Do not infer a state from a status label, a hold age or a lack of visible output. Measure these facts and quote them:

1. Holder alive: `kill -0 <holder pid>`, and its build child exists (`pgrep -P <pid>`).
2. Work moving: find the log that the hold writes (`lsof -p <pid>`), then compare its size 30 seconds apart.
3. Lock-file holders: `lsof <lock dir>/<lock>.hold.lock` lists only the holder's process tree and queued waiters.
4. Queue: read the full `host-lock.sh status` output. Do not pipe it through a filter that can hide queue lines.

A growing log means active work, even when the hold is long. If the measurements show a moving holder and a deep queue, tell the owner that the slow visible progress comes from the serial queue. Quote the hold time, the log growth and the queue depth. Append the measurements to the shared ledger, so that the owner can read them later beside `status.log`.

## 6. Coordinator repairs

On an escalation, or when the owner asks whether anything is stuck, the coordinator measures as in section 5. Then it repairs only what this session owns, and reports each repair to the owner with its evidence:

- **Possible hang** (build alive, no log growth for 15 minutes): report it to the owner with the measurements. Do not stop a hold on a guess. Stop it only when the owner agrees and this session owns it: send `SIGTERM` to the `host-lock.sh` wrapper pid, which stops the process group. Then tell the owner of the hold to requeue it. Never stop another session's holder.
- **Orphaned lock holder** (`ORPHANLOCK`, or `ORPHANED` in `host-lock.sh status`): the cause is usually a backgrounded child, such as a watchdog `sleep`, that inherited the hold's lock descriptor and outlived the job. Confirm with `ps` and the hold script that the process came from this session's finished hold and does no remaining work, then stop only that pid. Confirm that the lock passed to the next queued job. Never delete lock files or the lock root. Then send the evidence to the agent that owns the hold script, and tell it to remove the cause, for example to replace a watchdog subshell with `--max-hold`. Make sure the heartbeat runs (section 3): it reports this fault as `ORPHANLOCK` next time.
- **Stale wait loops** (`STALEWAIT`): confirm that the loop belongs to this session (its command contains this session's scratchpad path). A loop of this session that is older than `stale_wait_hours` is stale, because no valid wait lasts that long: stop it, unless one check (its job pid passes `kill -0`, or its log still grows) shows that it still waits for running work. Also stop a younger loop when the thing it waits for is gone (its job pid fails `kill -0`, or the file it reads no longer exists). Keep a younger loop whose job still runs. Tell the agent that started it to end its waits with its job, as section 1 says. Never stop the heartbeat's own loop. Do not kill a loop of another session or project. Report it to the owner instead.
- **Stopped or interim agent** with work left: resume it from its own next steps. Do not re-dispatch work that is already running.
- **Low disk:** remove worktrees and build folders of merged work only after `git status --porcelain` is empty there. Do not delete shared `DerivedData` or caches while builds run.
- **Recurring fault:** remove its cause at the source, in the briefs, the hold scripts or host-lock, so that it cannot recur. If the heartbeat is not running, start it as in section 3. If its script does not detect the fault, add a narrow read-only check to it, so that it is reported next time.

End each repair with a report to the owner: the measurements, what you changed, and what remains open.

Keep `units` current: add a unit when an agent starts and remove it when the work merges.

**Done:** every running worker belongs to a configured unit, `check` reports no `CONFIG` line, the heartbeat agent is looping on `watch`, `status.log` gains a line on every pass, and each repair, nudge and escalation appears in `heartbeat.log` or the shared ledger with its evidence.
