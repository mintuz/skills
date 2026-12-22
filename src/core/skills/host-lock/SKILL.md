---
name: host-lock
description: "WHEN running heavy local commands across concurrent agent sessions (xcodebuild, simulator runs, SwiftPM builds/tests, Playwright or headless browser captures, local model inference, large test suites) or coordinating machine load so the host does not thrash; NOT for dependency lockfiles (pnpm-lock.yaml, package-lock.json), lightweight file reads/edits, or cloud/CI-only work; serialises heavy jobs through one FIFO lock wrapper and bounds per-command concurrency."
---

# Host lock

Serialise heavy local commands across concurrent Claude Code, Codex, OMP and Antigravity sessions so the machine does not become the bottleneck.

Run the bundled script as `bash <absolute path of this folder>/scripts/host-lock.sh <subcommand> ...` (invoking `bash` explicitly works even when a copied skill loses the executable bit; it delegates to `host-lock.py` using Python 3's standard library). Run it with no arguments to see its usage.

All sessions share one default lock root: `/tmp/agent-locks-$(id -u)` (writable inside standard sandboxes, uniform across processes, cleared on reboot). Override it with `AGENT_LOCK_DIR` only when every coordinating session agrees on the same path.

## 1. Inspect host load and locks first

Before starting any heavy job, run:

```bash
bash <skill-dir>/scripts/host-lock.sh status
```

Read `cpus`, `load`, `disk`, active locks and the FIFO queue.

- If `load` is far above `cpus` even when no lock is held, inspect what is loading the machine without killing other sessions' processes.
- Do not classify timing-sensitive test timeouts or sluggish simulator UI interactions observed under extreme host load as confirmed product bugs; wait for load to settle or narrow the check, and report unverified timing failures as a gap ([gaps-are-not-passes](../principles/references/gaps-are-not-passes.md)).

## 2. Wrap every heavy command under `heavy`

```bash
bash <skill-dir>/scripts/host-lock.sh run heavy <owner> [--wait SECONDS] [--max-hold SECONDS] -- <command...>
```

- Set `<owner>` to `<harness>/<task>`, for example `claude/wakewise-020`, `codex/lowdown-ui` or `agy/skills-eval`.
- Route **every** heavy local workload through the single canonical `heavy` lock so every session excludes every other session:
  - `xcodebuild` (build, test, `test-without-building`);
  - simulator boot, install, launch, UI tests and screenshot sequences;
  - `swift build` and `swift test` on the host;
  - Playwright or headless browser capture batches;
  - on-device model inference;
  - heavy full-repo builds or test suites.
- Never invent a separate lock name or ad-hoc lock path (such as `swiftpm`, `/tmp/browser-render.lock` or `heavy-2`) for any CPU-, memory-, GPU- or simulator-heavy job: separate lock names give no mutual exclusion against `heavy`. Use a distinct lock name only for an unrelated non-CPU external resource (for example a specific attached physical device) that does not run local builds or heavy tests.
- Never create or remove lock files by hand. The wrapper uses kernel `flock(2)` locks inside a verified owner-only (`0700`) lock root, with strict FIFO queueing and a single monotonic `--wait` deadline. It passes the hold descriptor to the child, so the lock stays held if the wrapper dies while the workload runs. When the command exits, the wrapper stops what is left of the command's process group before it releases the lock. A leftover that even `SIGKILL` cannot stop (for example, one that runs as another user) keeps the lock only while it still holds the inherited descriptor; the wrapper reports it on stderr. On `SIGINT` or `SIGTERM`, it signals the child's process group and escalates to `SIGKILL` after a grace period.
- Run each wrapped command in the foreground. Do not background a heavy command or a watchdog (`( sleep N; kill … ) &`) inside a hold. A descendant that escapes the process group keeps the inherited hold descriptor, and the lock stays held after the job ends.
- Hold the lock per command (or one short cohesive sequence such as build, install and capture on one simulator), not for an entire task. Release it between steps so queued sessions get a turn. Cap every hold with `--max-hold 1800` (30 minutes) or less, instead of a watchdog. At the cap, the wrapper stops the command and its process group, releases the lock and exits `124`. Treat exit `124` as a failed run: narrow the command or split it before you queue it again. `--wait` defaults to `600` seconds (pass `--wait 1800` for long build queues).

## 3. Bound concurrency and scope inside the command

- `xcodebuild`: pass `-jobs 4 -parallel-testing-enabled NO -maximum-concurrent-test-simulator-destinations 1`.
- SwiftPM: run `swift build -j 4` and `swift test --no-parallel -j 4` (wrapped under `heavy`).
- Headless browsers and web test runners (Playwright, Vitest, Jest): use single-worker or tightly capped concurrency (`--workers=1` or `--maxWorkers=2`), wrap lower-priority capture batches with `nice -n 10`, and close browser instances immediately when the command ends.
- Other parallel build or test tools (`make`, `cargo`, `pytest`): cap `-j` or `-n` to at most half the host cores (2 to 4 on a shared machine).
- Run the narrowest proving command (one scheme, one target or one test class) before a full suite. Never loop a failing heavy command: diagnose and fix before re-acquiring the lock.
- Do not delete `DerivedData`, `.build` or shared module caches on a busy host; cold rebuilds are the most expensive jobs.
- **Subagents:** keep parallel subagents strictly on lightweight file, code and spec work (reading, editing, planning). Never fan out heavy builds, simulator runs or browser captures across parallel subagents; pass the `host-lock.sh` rule in subagent briefs and serialise every heavy command through the shared `heavy` lock.

## 4. Protect other sessions' locks and resources

- Keep at most one simulator booted per session. Shut down only simulators you own when the command ends (`xcrun simctl shutdown <udid>`). Never run `xcrun simctl shutdown all` or `xcrun simctl erase all`.
- Never kill another session's processes, never delete a live lock, and never delete the lock root directory (`/tmp/agent-locks-<uid>` or `$AGENT_LOCK_DIR`).
- When `status` reports `STALE (dead holder; auto-reclaims on next run)`, do not run `rm -rf` on the lock root or remove lock files by hand: the next `host-lock.sh run` reclaims the kernel lock and replaces the stale metadata automatically.
- When `status` reports `ORPHANED (holder pid … is dead; the lock is still held)`, the lock does not reclaim itself: the process in `held by:` still holds the hold descriptor. Do not delete lock files. Confirm with `ps` that the process came from this session's finished hold, then stop only that pid and run `status` again to see the lock pass to the next queued job. Report a process of another session to the user instead. Then remove the cause from the hold script, for example a backgrounded watchdog.

## 5. Handle exit code 75 (busy lock)

Exit code `75` means the lock remained busy for the entire `--wait` window.

- Never bypass the lock or start an unlocked fallback run.
- Use the wait for non-heavy work (reading, editing, planning) and retry later, or report the blocked check honestly as a gap with the active holder details from `host-lock.sh status`.

**Done:** every heavy command ran through `host-lock.sh run heavy` with bounded concurrency, owned simulators and browsers were closed on exit, and any blocked or load-affected check is reported with its observed evidence.
