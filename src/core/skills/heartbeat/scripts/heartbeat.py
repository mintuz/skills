#!/usr/bin/env python3
"""Liveness check for the background agents and lock jobs of one session.

usage:
  heartbeat.py check <config.json>
      One pass. Prints every current finding. Exit 0 when clean, 1 with findings, 2 on a config error.
  heartbeat.py watch <config.json> [--interval SECONDS] [--max-minutes MINUTES]
      Repeats passes (default every 600 s). Exits 1 and prints the findings as soon as a pass has a
      new or repeat-due finding. Exits 0 and prints QUIET when --max-minutes (default 60; 0 = no limit)
      passes first.

Each pass appends one line to status.log and each repair to heal.log, both next to the config.
watch keeps state.json next to the config: a finding wakes it again only after repeat_minutes.

Findings (one line each, code first):
  HEALED orphan-lock  killed an idle `sleep` that held the lock file after this session's holder died
  HEALED stale-wait   killed an `until` wait loop of this session older than stale_wait_hours
  ORPHANLOCK          the recorded holder is dead but another process still holds the lock file
                      (a non-sleep process, or any process when the holder's owner is not a unit's lock_owners)
  LONGHOLD            the live holder has held the lock longer than hold_minutes
  LOSTRUN <unit>      a hold log ended with exit 75 after the unit's last progress line, and nothing is queued
  STALL <unit>        the unit's progress logs are older than stall_minutes and it has no lock job
  DISK / LOAD         free disk below disk_gib / 1-minute load above load_per_cpu x cpus
  CONFIG              a unit matches no progress log, or lsof is missing
Reads host-lock's files directly: <lock>.holder.json, <lock>.hold.lock and <lock>.queue/.
"""
import glob, json, os, re, shutil, signal, subprocess, sys, time

DEFAULTS = {"lock": "heavy", "stall_minutes": 60, "hold_minutes": 45, "stale_wait_hours": 6,
            "disk_gib": 20, "load_per_cpu": 8, "repeat_minutes": 45}
SLEEP_RE = re.compile(r"^(\S*/)?sleep\s")


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def etime_seconds(e):
    days, _, rest = e.rpartition("-")
    nums = [int(x) for x in rest.split(":")]
    while len(nums) < 3:
        nums.insert(0, 0)
    return int(days or 0) * 86400 + nums[0] * 3600 + nums[1] * 60 + nums[2]


def processes():
    out = subprocess.run(["ps", "-A", "-o", "pid=,etime=,command="], capture_output=True, text=True).stdout
    rows = {}
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3:
            rows[int(parts[0])] = (etime_seconds(parts[1]), parts[2])
    return rows


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def lock_state(cfg):
    root = cfg.get("lock_dir") or os.environ.get("AGENT_LOCK_DIR") or f"/tmp/agent-locks-{os.getuid()}"
    name = cfg["lock"]
    holder = read_json(os.path.join(root, f"{name}.holder.json")) or {}
    hold_file = os.path.join(root, f"{name}.hold.lock")
    fd_pids = []
    if os.path.exists(hold_file):
        out = subprocess.run(["lsof", "-t", hold_file], capture_output=True, text=True).stdout
        fd_pids = sorted({int(p) for p in out.split()})
    queue = [read_json(p) or {} for p in sorted(glob.glob(os.path.join(root, f"{name}.queue", "*")))]
    # Queued waiters also open the hold file; only the holder's process tree counts as holding it.
    waiting = {q.get("pid") for q in queue}
    fd_pids = [p for p in fd_pids if p not in waiting]
    owners = [holder.get("owner", "")] if fd_pids else []
    owners += [q.get("owner", "") for q in queue]
    return holder, fd_pids, owners, len(queue)


def one_pass(cfg, here, kill=os.kill):
    now = time.time()
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
    findings = []

    def heal(key, line, pid):
        kill(pid, signal.SIGTERM)
        with open(os.path.join(here, "heal.log"), "a") as f:
            f.write(f"{stamp} {line}\n")
        findings.append((key, line))

    if not shutil.which("lsof"):
        findings.append(("CONFIG lsof", "CONFIG lsof not found: lock checks skipped"))
    procs = processes()
    holder, fd_pids, owners, queued = lock_state(cfg)
    hpid, hown = holder.get("pid"), holder.get("owner", "?")
    held_min = int((now - holder.get("started_epoch", now)) // 60)

    # The recorded holder is dead but its lock file is still open: a leftover descendant keeps the lock.
    # Repair only this session's holds: the lock is shared with other sessions.
    own_prefixes = tuple(p for u in cfg.get("units", {}).values() for p in u.get("lock_owners", []))
    own_hold = bool(own_prefixes) and hown.startswith(own_prefixes)
    if fd_pids and isinstance(hpid, int) and not alive(hpid):
        for pid in fd_pids:
            cmd = procs.get(pid, (0, ""))[1]
            if own_hold and SLEEP_RE.match(cmd):
                heal("HEALED orphan-lock", f"HEALED orphan-lock killed {pid} '{cmd}' that held {cfg['lock']} after holder {hpid} ({hown}) died", pid)
            else:
                findings.append(("ORPHANLOCK", f"ORPHANLOCK holder {hpid} ({hown}) is dead, {held_min} min; pid {pid} '{cmd[:120]}' still holds the lock file"))
    elif fd_pids and held_min > cfg["hold_minutes"]:
        findings.append(("LONGHOLD", f"LONGHOLD {hown} pid {hpid} has held {cfg['lock']} {held_min} min: measure its log growth before acting"))

    marker = cfg.get("session_marker")
    for pid, (age, cmd) in procs.items():
        if marker and marker in cmd and re.search(r"\buntil\b", cmd) and "heartbeat.py" not in cmd \
                and age > cfg["stale_wait_hours"] * 3600:
            heal(f"HEALED stale-wait {pid}", f"HEALED stale-wait killed {pid} (running {age // 3600} h) {cmd[-120:]}", pid)

    disk = shutil.disk_usage(here).free / 2**30
    if disk < cfg["disk_gib"]:
        findings.append(("DISK", f"DISK free {disk:.1f} GiB < {cfg['disk_gib']}"))
    load, cpus = os.getloadavg()[0], os.cpu_count() or 1
    if load > cfg["load_per_cpu"] * cpus:
        findings.append(("LOAD", f"LOAD 1-min {load:.0f} on {cpus} cpus"))

    status = [f"lock {hown if fd_pids else 'free'} {held_min if fd_pids else 0} min, queue {queued}",
              f"disk {disk:.1f} GiB", f"load {load:.1f}"]
    for unit, u in cfg.get("units", {}).items():
        logs = [p for pat in u.get("logs", []) for p in glob.glob(os.path.join(here, pat), recursive=True)]
        if not logs:
            findings.append((f"CONFIG {unit}", f"CONFIG {unit} matches no progress log"))
            continue
        newest = max(os.path.getmtime(p) for p in logs)
        age = int((now - newest) // 60)
        has_job = any(o.startswith(tuple(u.get("lock_owners", []))) for o in owners if o)
        status.append(f"{unit} log {age} min, lock job {'yes' if has_job else 'no'}")
        nudge = u.get("nudge", "?")
        if not has_job:
            for p in [p for pat in u.get("hold_logs", []) for p in glob.glob(os.path.join(here, pat), recursive=True)]:
                if os.path.getmtime(p) > newest:
                    with open(p, errors="ignore") as f:
                        tail = f.read()[-2000:]
                    if "exit=75" in tail or "busy after" in tail:
                        findings.append((f"LOSTRUN {unit}", f"LOSTRUN {unit} {os.path.relpath(p, here)} ended with exit 75 after the last progress line ({age} min ago), nothing queued; nudge {nudge}"))
            if age > cfg["stall_minutes"]:
                findings.append((f"STALL {unit}", f"STALL {unit} progress silent {age} min, no lock job; nudge {nudge}"))

    with open(os.path.join(here, "status.log"), "a") as f:
        f.write(f"{stamp} | " + " | ".join(status) + "\n")
    return findings


def due(findings, here, repeat_minutes):
    """Keep the findings that are new or whose repeat interval has passed; count how often each was reported."""
    path = os.path.join(here, "state.json")
    state, now, out = read_json(path) or {}, time.time(), []
    state = {k: v for k, v in state.items() if k in {key for key, _ in findings}}
    for key, line in findings:
        s = state.setdefault(key, {"reported": 0, "count": 0})
        if key.startswith("HEALED") or now - s["reported"] >= repeat_minutes * 60:
            s["reported"], s["count"] = now, s["count"] + 1
            out.append(f"{line} [report {s['count']}]")
    with open(path, "w") as f:
        json.dump(state, f)
    return out


def main(argv):
    if len(argv) < 2 or argv[0] not in ("check", "watch"):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    here = os.path.dirname(os.path.abspath(argv[1]))
    cfg = read_json(argv[1])
    if not isinstance(cfg, dict):
        print(f"CONFIG cannot read {argv[1]}", file=sys.stderr)
        return 2
    cfg = {**DEFAULTS, **cfg}
    if argv[0] == "check":
        lines = [line for _, line in one_pass(cfg, here)]
        print("\n".join(lines))
        return 1 if lines else 0
    opts = dict(zip(argv[2::2], argv[3::2]))
    interval = float(opts.get("--interval", 600))
    max_minutes = float(opts.get("--max-minutes", 60))
    deadline = time.monotonic() + max_minutes * 60 if max_minutes > 0 else float("inf")
    while True:
        lines = due(one_pass(cfg, here), here, cfg["repeat_minutes"])
        if lines:
            print("\n".join(lines))
            return 1
        if time.monotonic() + interval > deadline:
            print("QUIET")
            return 0
        time.sleep(interval)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
