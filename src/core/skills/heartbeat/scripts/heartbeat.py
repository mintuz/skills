#!/usr/bin/env python3
"""Liveness check for the background agents and lock jobs of one session.

usage:
  heartbeat.py check <config.json>
      One pass. Prints every current finding. Exit 0 when clean, 1 with findings, 2 on a config error.
  heartbeat.py watch <config.json> [--interval SECONDS] [--max-minutes MINUTES]
      Repeats passes (default every 600 s). Exits 1 and prints the findings as soon as a pass has a
      new or repeat-due finding. Exits 0 and prints QUIET when --max-minutes (default 60; 0 = no limit)
      passes first.

The script only reads: it never signals a process. Each pass appends one line to status.log next to
the config. watch keeps state.json next to the config: a finding wakes it again only after repeat_minutes.

Findings (one line each, code first):
  ORPHANLOCK          the recorded holder is dead but another process still holds the lock file
  STALEWAIT           a shell `until … ; do` loop of this session is older than stale_wait_hours
  LONGHOLD            the live holder has held the lock longer than hold_minutes
  LOSTRUN <unit>      a hold log's last exit=N is 75, it is newer than the unit's last progress line,
                      and the unit has no running or live queued job
  STALL <unit>        the unit's progress logs are older than stall_minutes and it has no lock job
  DISK / LOAD         free disk below disk_gib / 1-minute load above load_per_cpu x cpus
  CONFIG              a unit matches no progress log, or ps or lsof is missing, fails or hangs
Reads host-lock's files directly: <lock>.holder.json, <lock>.hold.lock and <lock>.queue/.
"""
import fcntl, fnmatch, glob, json, os, re, shutil, subprocess, sys, time

DEFAULTS = {"lock": "heavy", "stall_minutes": 60, "hold_minutes": 45, "stale_wait_hours": 6,
            "disk_gib": 20, "load_per_cpu": 8, "repeat_minutes": 45}
SHELL_WAIT_RE = re.compile(r"^(\S*/)?(ba|z|da|k)?sh\s+-c\s.*\buntil\b.*;\s*do\b")
EXIT_RE = re.compile(r"\bexit=(\d+)\b")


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


def observe(cmd, ok=(0,)):
    """stdout of a read-only inspection command, or None when it is missing, fails or hangs."""
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return result.stdout if result.returncode in ok else None


def lsof_pids(path):
    """`lsof -t` output, "" when nobody has the file open, or None when lsof is missing, fails or hangs.
    lsof exits 1 both for "no process" and for some errors; only a quiet exit 1 means "no process"."""
    try:
        result = subprocess.run(["lsof", "-t", path], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode == 0:
        return result.stdout
    if result.returncode == 1 and not result.stdout.strip() and not result.stderr.strip():
        return ""
    return None


def processes():
    """{pid: (ppid, age in seconds, command)} for every process, or None when ps fails."""
    out = observe(["ps", "-A", "-o", "pid=,ppid=,etime=,command="])
    if out is None:
        return None
    rows = {}
    for line in out.splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4:
            rows[int(parts[0])] = (int(parts[1]), etime_seconds(parts[2]), parts[3])
    return rows


def owns(owner, patterns):
    """lock_owners entries match an owner exactly, or as a glob such as `claude/story-005-*`."""
    return any(fnmatch.fnmatchcase(owner, p) for p in patterns)


def holder_dead(holder, procs, now):
    pid = holder.get("pid")
    if not isinstance(pid, int):
        return False
    if not alive(pid):
        return True
    # A process that started after the hold began is a reused pid, not the holder.
    age = procs.get(pid, (0, None, ""))[1]
    return age is not None and now - age > holder.get("started_epoch", now) + 2


def ticket_live(path):
    """A waiter keeps a flock on its queue ticket; a ticket nobody locks is left over from a dead waiter."""
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    except OSError:
        return True
    finally:
        os.close(fd)


def ancestors(procs):
    pids, pid = set(), os.getpid()
    while pid > 1 and pid not in pids:
        pids.add(pid)
        pid = procs.get(pid, (0,))[0]
    return pids


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def lock_root(cfg):
    return cfg.get("lock_dir") or os.environ.get("AGENT_LOCK_DIR") or f"/tmp/agent-locks-{os.getuid()}"


def lock_state(cfg):
    root, name = lock_root(cfg), cfg["lock"]
    holder = read_json(os.path.join(root, f"{name}.holder.json")) or {}
    hold_file = os.path.join(root, f"{name}.hold.lock")
    out = lsof_pids(hold_file) if os.path.exists(hold_file) else ""
    known = out is not None
    fd_pids = sorted({int(p) for p in (out or "").split()})
    tickets = sorted(glob.glob(os.path.join(root, f"{name}.queue", "*")))
    queue = [read_json(p) or {} for p in tickets if ticket_live(p)]
    # Queued waiters also open the hold file; only the holder's process tree counts as holding it.
    waiting = {q.get("pid") for q in queue}
    fd_pids = [p for p in fd_pids if p not in waiting]
    # When the holders are unknown, assume the recorded holder still runs rather than call its unit idle.
    owners = [holder.get("owner", "")] if fd_pids or (holder and not known) else []
    owners += [q.get("owner", "") for q in queue]
    return holder, fd_pids, owners, len(queue), known


def one_pass(cfg, here):
    now = time.time()
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
    findings = []

    procs = processes()
    if procs is None:
        findings.append(("CONFIG ps", "CONFIG ps missing, failed or hung: process checks skipped"))
        procs = {}
    holder, fd_pids, owners, queued, known = lock_state(cfg)
    if not known:
        findings.append(("CONFIG lsof", "CONFIG lsof missing, failed or hung: lock checks skipped"))
    hpid, hown = holder.get("pid"), holder.get("owner", "?")
    held_min = int((now - holder.get("started_epoch", now)) // 60)

    # The recorded holder is dead but its lock file is still open: a leftover descendant keeps the lock.
    own_patterns = [p for u in cfg.get("units", {}).values() for p in u.get("lock_owners", [])]
    if fd_pids and holder_dead(holder, procs, now):
        session = "this session's hold" if owns(hown, own_patterns) else "another session's hold"
        for pid in fd_pids:
            cmd = procs.get(pid, (0, 0, ""))[2]
            findings.append((f"ORPHANLOCK {hpid} {pid}", f"ORPHANLOCK holder {hpid} ({hown}, {session}) is dead, {held_min} min; pid {pid} '{cmd[:120]}' still holds the lock file"))
    elif fd_pids and held_min > cfg["hold_minutes"]:
        findings.append((f"LONGHOLD {hpid}", f"LONGHOLD {hown} pid {hpid} has held {cfg['lock']} {held_min} min: measure its log growth before acting"))

    # A shell `until … ; do` loop of this session that has waited longer than any hold can wait.
    marker, mine = cfg.get("session_marker"), ancestors(procs)
    for pid, (_, age, cmd) in procs.items():
        if marker and marker in cmd and SHELL_WAIT_RE.match(cmd) and "heartbeat.py" not in cmd \
                and pid not in mine and age > cfg["stale_wait_hours"] * 3600:
            findings.append((f"STALEWAIT {pid}", f"STALEWAIT pid {pid} has waited {age // 3600} h: {cmd[-120:]}"))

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
        has_job = any(owns(o, u.get("lock_owners", [])) for o in owners if o)
        status.append(f"{unit} log {age} min, lock job {'yes' if has_job else 'no'}")
        nudge = u.get("nudge", "?")
        if not has_job:
            for p in [p for pat in u.get("hold_logs", []) for p in glob.glob(os.path.join(here, pat), recursive=True)]:
                if os.path.getmtime(p) > newest:
                    with open(p, errors="ignore") as f:
                        tail = f.read()[-2000:]
                    # The hold's final exit record decides; without one, its last line must be the busy message.
                    exits = EXIT_RE.findall(tail)
                    last = tail.strip().splitlines()[-1] if tail.strip() else ""
                    if exits[-1:] == ["75"] or (not exits and "busy after" in last):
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
        if now - s["reported"] >= repeat_minutes * 60:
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
        left = deadline - time.monotonic()
        if left <= 0:
            print("QUIET")
            return 0
        time.sleep(min(interval, left))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
