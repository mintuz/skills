#!/usr/bin/env python3
"""Machine-wide FIFO lock wrapper and host-load inspector for concurrent agent sessions.

Portable across macOS and Linux using Python 3 standard library only:
- Verified dir_fd-anchored lock root (owner UID check, O_NOFOLLOW, mode 0700, fail-closed).
- Kernel flock(2) on permanent meta/hold files eliminates stale-mutex races and PID-reuse bugs.
- Hold lock fd is inherited by the child workload and closed without LOCK_UN, so kernel lock
  ownership tracks the workload's lifetime across wrapper SIGKILL and descendants that escape
  the process group (unless a descendant explicitly closes inherited descriptors).
- When the command exits, leftover members of its process group are stopped before release, so a
  stray background child (for example a watchdog sleep) cannot keep the lock held.
- Per-waiter queue tickets are flocked before atomic rename publication, preventing status races.
- Process-group execution (start_new_session=True + os.killpg) handles SIGINT/SIGTERM cleanly.
- One monotonic deadline bounds metadata acquisition, enqueueing, and queue waiting.
"""

import errno
import fcntl
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time

USAGE = """\
Usage:
  host-lock.sh run <lock-name> <owner> [--wait SECONDS] [--max-hold SECONDS] -- <command...>
  host-lock.sh status [<lock-name>]

Canonical lock name:
  heavy    Shared host-capacity gate for all heavy local jobs (xcodebuild, simulators,
           swift build/test, Playwright/browser captures, local inference, large builds/tests)

Environment:
  AGENT_LOCK_DIR            Override lock root (default: /tmp/agent-locks-<uid>)
  AGENT_LOCK_POLL_INTERVAL  Wait poll interval in seconds (default: 2)
  AGENT_LOCK_KILL_GRACE     Seconds before SIGKILL on cancelled process group (default: 5)

Exit codes:
  0 or <cmd>  Command exit status (or 0 for status)
  2           Usage error
  75          Lock busy for the entire --wait window (default: 600 s)
  124         Command ran longer than --max-hold and was stopped with its process group
"""

NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)


def die(code: int, message: str) -> None:
    sys.stderr.write(f"host-lock: {message}\n")
    sys.exit(code)


def usage() -> None:
    sys.stderr.write(USAGE)
    sys.exit(2)


def validate_name(name: str) -> str:
    if not name or name in (".", "..") or not NAME_RE.match(name):
        die(2, f"invalid lock name '{name}': use letters, digits, '.', '_' and '-'")
    return name


def parse_non_negative_int(raw: str) -> int:
    if not re.fullmatch(r"[0-9]+", raw):
        die(2, f"expected a non-negative integer, got '{raw}'")
    return int(raw)


def parse_positive_float(raw: str, default: float) -> float:
    try:
        val = float(raw)
        if val > 0:
            return val
    except (TypeError, ValueError):
        pass
    return default


def get_lock_root() -> str:
    env_dir = os.environ.get("AGENT_LOCK_DIR")
    if env_dir:
        return env_dir
    return f"/tmp/agent-locks-{os.getuid()}"


def open_verified_dir(path: str, create: bool, parent_fd=None) -> int:
    """Open a directory without following symlinks, verifying current-UID ownership and 0700 mode."""
    if parent_fd is None:
        # Strip trailing slashes and '/.' so POSIX O_NOFOLLOW cannot bypass a symlink leaf.
        path = os.path.normpath(path)
        if not path or path in (".", ".."):
            die(1, f"invalid lock directory path '{path}'")
    if create:
        try:
            if parent_fd is None:
                os.mkdir(path, 0o700)
            else:
                os.mkdir(path, 0o700, dir_fd=parent_fd)
        except FileExistsError:
            pass
        except OSError as exc:
            die(1, f"cannot create lock directory '{path}': {exc}")

    flags = os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
    try:
        if parent_fd is None:
            dfd = os.open(path, flags)
        else:
            dfd = os.open(path, flags, dir_fd=parent_fd)
    except OSError as exc:
        die(1, f"cannot safely open lock directory '{path}': {exc}")

    try:
        st = os.fstat(dfd)
        if not stat.S_ISDIR(st.st_mode):
            die(1, f"lock path '{path}' is not a directory")
        if st.st_uid != os.getuid():
            die(1, f"refusing untrusted lock directory '{path}' owned by uid {st.st_uid}")
        if (st.st_mode & 0o077) != 0:
            if create:
                try:
                    os.fchmod(dfd, 0o700)
                except OSError as exc:
                    die(1, f"cannot tighten permissions on '{path}': {exc}")
                st = os.fstat(dfd)
            if (st.st_mode & 0o077) != 0:
                die(1, f"refusing group/world-accessible lock directory '{path}' (mode {oct(stat.S_IMODE(st.st_mode))})")
        return dfd
    except BaseException:
        close_fd(dfd)
        raise


def open_lock_file_at(dir_fd: int, filename: str) -> int:
    flags = os.O_CREAT | os.O_RDWR | O_NOFOLLOW | O_CLOEXEC
    # macOS can return ENOENT for O_CREAT while other processes create the same file at the same
    # moment, so retry briefly before failing.
    for _ in range(20):
        try:
            return os.open(filename, flags, 0o600, dir_fd=dir_fd)
        except FileNotFoundError:
            time.sleep(0.01)
    return os.open(filename, flags, 0o600, dir_fd=dir_fd)


def try_flock_nb(fd: int, shared: bool = False) -> bool:
    op = (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB
    try:
        fcntl.flock(fd, op)
        return True
    except BlockingIOError:
        return False
    except OSError as exc:
        if exc.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
            return False
        raise


def unlock_fd(fd: int) -> None:
    try:
        fcntl.flock(fd, fcntl.LOCK_UN)
    except OSError:
        pass


def close_fd(fd) -> None:
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass


def atomic_write_text_at(dir_fd: int, filename: str, content: str) -> None:
    tmp = f".{filename}.tmp.{os.getpid()}"
    fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC | O_NOFOLLOW | O_CLOEXEC, 0o600, dir_fd=dir_fd)
    try:
        os.write(fd, content.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, filename, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)


def read_json_at(dir_fd: int, filename: str):
    try:
        fd = os.open(filename, os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC, dir_fd=dir_fd)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            data = json.load(fh)
            return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def acquire_meta(meta_fd: int, deadline: float, signal_state: dict, allow_immediate: bool = False) -> bool:
    """Acquire the short-lived metadata flock strictly within deadline."""
    immediate = allow_immediate
    while True:
        if signal_state.get("sig") is not None:
            return False
        if not immediate and time.monotonic() >= deadline:
            return False
        immediate = False
        if try_flock_nb(meta_fd):
            return True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        time.sleep(min(0.02, remaining))


def list_queue_at(queue_fd: int) -> list:
    try:
        entries = os.listdir(queue_fd)
    except OSError:
        return []
    return sorted(e for e in entries if e.endswith(".lock") and not e.startswith("."))


def prune_dead_waiters_locked(queue_fd: int, own_ticket: str) -> None:
    for entry in list_queue_at(queue_fd):
        if entry == own_ticket:
            continue
        try:
            tfd = os.open(entry, os.O_RDWR | O_NOFOLLOW | O_CLOEXEC, dir_fd=queue_fd)
        except OSError:
            continue
        try:
            if try_flock_nb(tfd):
                try:
                    os.unlink(entry, dir_fd=queue_fd)
                except FileNotFoundError:
                    pass
                unlock_fd(tfd)
        finally:
            close_fd(tfd)


def probe_flock_busy_at(dir_fd: int, filename: str, shared: bool = True):
    """Non-blocking read-only probe: True if exclusively locked, False if free, None if missing."""
    try:
        fd = os.open(filename, os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC, dir_fd=dir_fd)
    except OSError:
        return None
    try:
        if try_flock_nb(fd, shared=shared):
            unlock_fd(fd)
            return False
        return True
    finally:
        close_fd(fd)


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def observe(cmd: list, ok=(0,)):
    """stdout of a read-only inspection command, or None when it is missing, fails or hangs."""
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return result.stdout if result.returncode in ok else None


def leader_exited(proc: subprocess.Popen) -> bool:
    """True once the command has exited, without reaping it: the zombie keeps its pid, which is
    also the process-group id, reserved, so the group cannot be confused with a new one."""
    if proc.returncode is not None:
        return True
    if hasattr(os, "waitid"):
        try:
            return os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
        except ChildProcessError:
            return True
    # Python builds without os.waitid (macOS before 3.13): an exited, unreaped child is a zombie,
    # and any other state ps reports means it still runs.
    out = observe(["ps", "-o", "stat=", "-p", str(proc.pid)])
    if out is not None and out.strip():
        return out.strip().startswith("Z")
    # ps failed: ask poll(), which reaps. Cleanup then signals the group by id while it exists.
    return proc.poll() is not None


def group_members(pgid: int):
    """Pids in the process group other than its leader, or None when ps fails."""
    out = observe(["ps", "-A", "-o", "pid=,pgid="])
    if out is None:
        return None
    members = set()
    for line in out.split("\n"):
        parts = line.split()
        if len(parts) == 2 and parts[1] == str(pgid) and parts[0] != str(pgid):
            members.add(int(parts[0]))
    return members


def terminate_process_group(proc: subprocess.Popen, sig: int, grace_secs: float) -> None:
    """Signal the command's process group until it is empty, escalating to SIGKILL after the grace
    period, and only then reap the leader."""
    pgid = proc.pid

    def signal_group(s: int) -> None:
        # ponytail: if a fallback poll() has already reaped the leader (no os.waitid and no ps),
        # killpg still reaches the group while it has members, because a group id is not reused
        # while its group exists. A theoretical reuse window remains once the group empties.
        try:
            os.killpg(pgid, s)
        except ProcessLookupError:
            pass
        except PermissionError:
            # os.kill, not proc.send_signal: send_signal polls and could reap the leader early.
            # The leader's pid is only ours while it is unreaped.
            if proc.returncode is None:
                try:
                    os.kill(pgid, s)
                except OSError:
                    pass

    def wait_empty(deadline: float) -> bool:
        while time.monotonic() < deadline:
            if leader_exited(proc) and group_members(pgid) == set():
                return True
            time.sleep(0.1)
        return False

    signal_group(sig)
    if not wait_empty(time.monotonic() + grace_secs):
        signal_group(signal.SIGKILL)
        # A member that survives even SIGKILL and still holds hold_fd keeps the kernel lock.
        if not wait_empty(time.monotonic() + 5.0):
            sys.stderr.write(f"host-lock: process group {pgid} still has members after SIGKILL\n")
    try:
        proc.wait(timeout=1.0)
    except subprocess.TimeoutExpired:
        pass


def cmd_run(args: list) -> int:
    if len(args) < 3:
        usage()
    name = validate_name(args[0])
    owner = args[1].replace("\n", " ").replace("\r", " ").strip()
    if not owner:
        die(2, "owner must not be empty")
    rest = args[2:]

    wait_secs = 600
    max_hold = 0
    while len(rest) >= 2 and rest[0] in ("--wait", "--max-hold"):
        if rest[0] == "--wait":
            wait_secs = parse_non_negative_int(rest[1])
        else:
            max_hold = parse_non_negative_int(rest[1])
        rest = rest[2:]
    if rest and rest[0] == "--":
        rest = rest[1:]
    if not rest:
        usage()

    poll_interval = parse_positive_float(os.environ.get("AGENT_LOCK_POLL_INTERVAL", ""), 2.0)
    kill_grace = parse_positive_float(os.environ.get("AGENT_LOCK_KILL_GRACE", ""), 5.0)
    lock_root = get_lock_root()
    root_fd = open_verified_dir(lock_root, create=True)

    meta_name = f"{name}.meta.lock"
    hold_name = f"{name}.hold.lock"
    holder_name = f"{name}.holder.json"
    seq_name = f"{name}.seq"
    queue_name = f"{name}.queue"

    cmd_summary = " ".join(rest)[:240]
    nonblocking = wait_secs == 0
    deadline = time.monotonic() + wait_secs

    signal_state = {"sig": None}

    def handle_signal(signum, _frame):
        if signal_state["sig"] is None:
            signal_state["sig"] = signum

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)
    # An inherited SIG_IGN for SIGCHLD makes the kernel reap the command at once, which loses the
    # zombie that keeps its process-group id reserved during cleanup.
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)

    meta_fd = open_lock_file_at(root_fd, meta_name)
    hold_fd = open_lock_file_at(root_fd, hold_name)
    queue_fd = None
    ticket_fd = None
    ticket_name = ""
    holding = False

    def format_busy_message(queued_count: int) -> str:
        info = read_json_at(root_fd, holder_name) or {}
        h_owner = info.get("owner", "unknown")
        h_pid = info.get("pid", "unknown")
        h_utc = info.get("started_utc", "unknown")
        return (
            f"host-lock: {name} busy after {wait_secs}s "
            f"(held by {h_owner} pid={h_pid} since {h_utc}; queued={queued_count})\n"
        )

    try:
        # Step 1: Enqueue with a kernel-locked ticket created hidden and published via atomic rename.
        if not acquire_meta(meta_fd, deadline, signal_state, allow_immediate=nonblocking):
            if signal_state["sig"] is not None:
                return 128 + signal_state["sig"]
            sys.stderr.write(format_busy_message(0))
            return 75

        try:
            queue_fd = open_verified_dir(queue_name, create=True, parent_fd=root_fd)
            seq = 0
            try:
                sfd = os.open(seq_name, os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC, dir_fd=root_fd)
                with os.fdopen(sfd, "r", encoding="utf-8") as sf:
                    raw_seq = sf.read().strip()
                    if raw_seq.isdigit():
                        seq = int(raw_seq)
            except OSError:
                pass
            next_seq = seq + 1
            atomic_write_text_at(root_fd, seq_name, f"{next_seq}\n")

            final_ticket = f"{next_seq:010d}.{os.getpid()}.lock"
            tmp_ticket = f".{final_ticket}.tmp.{os.getpid()}"
            ticket_fd = open_lock_file_at(queue_fd, tmp_ticket)
            if not try_flock_nb(ticket_fd):
                try:
                    os.unlink(tmp_ticket, dir_fd=queue_fd)
                except FileNotFoundError:
                    pass
                die(1, f"failed to lock own ticket {final_ticket}")
            queued_utc = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            ticket_payload = json.dumps(
                {
                    "owner": owner,
                    "pid": os.getpid(),
                    "queued_utc": queued_utc,
                    "cmd": cmd_summary,
                }
            )
            os.ftruncate(ticket_fd, 0)
            os.lseek(ticket_fd, 0, os.SEEK_SET)
            os.write(ticket_fd, (ticket_payload + "\n").encode("utf-8"))
            os.replace(tmp_ticket, final_ticket, src_dir_fd=queue_fd, dst_dir_fd=queue_fd)
            ticket_name = final_ticket
        finally:
            unlock_fd(meta_fd)

        # Step 2: Wait for FIFO head + hold_fd strictly within the single monotonic deadline.
        allow_once = nonblocking
        while True:
            if signal_state["sig"] is not None:
                return 128 + signal_state["sig"]
            if not allow_once and time.monotonic() >= deadline:
                sys.stderr.write(format_busy_message(len(list_queue_at(queue_fd))))
                return 75

            if not acquire_meta(meta_fd, deadline, signal_state, allow_immediate=allow_once):
                if signal_state["sig"] is not None:
                    return 128 + signal_state["sig"]
                sys.stderr.write(format_busy_message(len(list_queue_at(queue_fd))))
                return 75

            queued_total = 0
            try:
                is_immediate = allow_once
                if not is_immediate and time.monotonic() >= deadline:
                    queued_total = len(list_queue_at(queue_fd))
                    sys.stderr.write(format_busy_message(queued_total))
                    return 75
                allow_once = False

                prune_dead_waiters_locked(queue_fd, ticket_name)
                queue = list_queue_at(queue_fd)
                queued_total = len(queue)
                if not is_immediate and time.monotonic() >= deadline:
                    sys.stderr.write(format_busy_message(queued_total))
                    return 75
                if queue and queue[0] == ticket_name and try_flock_nb(hold_fd):
                    holding = True
                    now_epoch = int(time.time())
                    now_utc = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now_epoch))
                    holder_payload = json.dumps(
                        {
                            "pid": os.getpid(),
                            "owner": owner,
                            "started_epoch": now_epoch,
                            "started_utc": now_utc,
                            "cmd": cmd_summary,
                        }
                    )
                    atomic_write_text_at(root_fd, holder_name, holder_payload + "\n")
                    try:
                        os.unlink(ticket_name, dir_fd=queue_fd)
                    except FileNotFoundError:
                        pass
                    ticket_name = ""
                    unlock_fd(ticket_fd)
                    close_fd(ticket_fd)
                    ticket_fd = None
                    break
            finally:
                unlock_fd(meta_fd)

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                sys.stderr.write(format_busy_message(queued_total))
                return 75

            sleep_until = min(deadline, time.monotonic() + poll_interval)
            while True:
                if signal_state["sig"] is not None:
                    return 128 + signal_state["sig"]
                left = sleep_until - time.monotonic()
                if left <= 0:
                    break
                time.sleep(min(0.05, left))

        # Step 3: Run workload in its own session/process group, passing ONLY hold_fd so kernel
        # lock ownership tracks workload + descendant lifetime even across parent exit or SIGKILL.
        if signal_state["sig"] is not None:
            return 128 + signal_state["sig"]

        try:
            proc = subprocess.Popen(
                rest,
                start_new_session=True,
                close_fds=True,
                pass_fds=(hold_fd,),
            )
        except FileNotFoundError:
            sys.stderr.write(f"host-lock: command not found: {rest[0]}\n")
            return 127
        except PermissionError:
            sys.stderr.write(f"host-lock: permission denied: {rest[0]}\n")
            return 126

        hold_deadline = time.monotonic() + max_hold if max_hold else None
        while True:
            if signal_state["sig"] is not None:
                sig = signal_state["sig"]
                terminate_process_group(proc, sig, kill_grace)
                return 128 + sig
            if leader_exited(proc):
                # Stop leftover group members (such as a watchdog sleep) so they cannot keep hold_fd.
                # An unknown group (ps failed) is treated as one that still has members.
                if group_members(proc.pid) != set():
                    terminate_process_group(proc, signal.SIGTERM, kill_grace)
                rc = proc.wait()
                if rc < 0:
                    return 128 + (-rc)
                return rc
            if hold_deadline is not None and time.monotonic() >= hold_deadline and not leader_exited(proc):
                sys.stderr.write(f"host-lock: {name} hold exceeded --max-hold {max_hold}s; stopped the command\n")
                terminate_process_group(proc, signal.SIGTERM, kill_grace)
                return 124
            # Without os.waitid each exit check runs ps, so check less often.
            time.sleep(0.05 if hasattr(os, "waitid") else 0.5)

    finally:
        # Never call LOCK_UN on hold_fd: close_fd drops only this process's reference, so the
        # kernel retains the lock automatically if any protected descendant still holds hold_fd.
        if ticket_name or holding:
            cleanup_deadline = time.monotonic() + 2.0
            no_sig = {"sig": None}
            got_meta = acquire_meta(meta_fd, cleanup_deadline, no_sig)
            try:
                if got_meta:
                    if ticket_name and queue_fd is not None:
                        try:
                            os.unlink(ticket_name, dir_fd=queue_fd)
                        except FileNotFoundError:
                            pass
                    if holding:
                        close_fd(hold_fd)
                        hold_fd = None
                        # Clear holder metadata only while owning meta_fd and when hold.lock is free.
                        if probe_flock_busy_at(root_fd, hold_name) is False:
                            info = read_json_at(root_fd, holder_name)
                            if info is None or info.get("pid") == os.getpid():
                                try:
                                    os.unlink(holder_name, dir_fd=root_fd)
                                except FileNotFoundError:
                                    pass
            finally:
                if got_meta:
                    unlock_fd(meta_fd)
        if ticket_fd is not None:
            unlock_fd(ticket_fd)
            close_fd(ticket_fd)
        close_fd(hold_fd)
        close_fd(queue_fd)
        close_fd(meta_fd)
        close_fd(root_fd)


def format_load() -> str:
    try:
        out = subprocess.check_output(["uptime"], text=True, stderr=subprocess.DEVNULL).strip()
        if out:
            return out
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        l1, l5, l15 = os.getloadavg()
        return f"load averages: {l1:.2f} {l5:.2f} {l15:.2f}"
    except OSError:
        return "unknown"


def format_disk() -> str:
    try:
        usage_stats = shutil.disk_usage(".")
        gib = 1024 ** 3
        pct = int(round((usage_stats.used / usage_stats.total) * 100)) if usage_stats.total else 0
        return (
            f"{usage_stats.free / gib:.1f} GiB free of {usage_stats.total / gib:.1f} GiB "
            f"({pct}% used)"
        )
    except OSError:
        return "unknown"


def holder_gone(pid: int, started_epoch, now_epoch: int) -> bool:
    """True when the holder pid is dead, or now names a process that started after the hold began."""
    if not pid_alive(pid):
        return True
    if not isinstance(started_epoch, int):
        return False
    out = (observe(["ps", "-o", "etime=", "-p", str(pid)], ok=(0, 1)) or "").strip()
    try:
        days, _, rest = out.rpartition("-")
        nums = [int(x) for x in rest.split(":")]
    except ValueError:
        return False
    while len(nums) < 3:
        nums.insert(0, 0)
    age = int(days or 0) * 86400 + nums[0] * 3600 + nums[1] * 60 + nums[2]
    return now_epoch - age > started_epoch + 2


def format_fd_holders(path: str, exclude: set) -> str:
    """PIDs (with commands) that have `path` open, excluding queued waiters; lsof is optional."""
    out = observe(["lsof", "-t", path], ok=(0, 1))
    if out is None:
        return "unknown (lsof missing or failed)"
    pids = sorted({int(p) for p in out.split()} - exclude - {os.getpid()})
    if not pids:
        return "unknown"
    parts = []
    for pid in pids:
        cmd = (observe(["ps", "-o", "command=", "-p", str(pid)], ok=(0, 1)) or "").strip()
        parts.append(f"{pid} ({cmd[:80]})" if cmd else str(pid))
    return ", ".join(parts)


def print_lock_status(root_fd: int, lock_root: str, name: str) -> bool:
    hold_name = f"{name}.hold.lock"
    holder_name = f"{name}.holder.json"
    queue_name = f"{name}.queue"

    busy = probe_flock_busy_at(root_fd, hold_name)
    info = read_json_at(root_fd, holder_name)

    queue_fd = None
    queue_entries = []
    try:
        queue_fd = os.open(queue_name, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, dir_fd=root_fd)
        queue_entries = list_queue_at(queue_fd)
    except OSError:
        queue_fd = None

    try:
        has_active_holder = busy is True or info is not None
        if not has_active_holder and not queue_entries:
            return False

        print(f"lock: {name}")
        now_epoch = int(time.time())
        if busy is True:
            h_pid = info.get("pid", "unknown") if info else "unknown"
            h_owner = info.get("owner", "unknown") if info else "unknown"
            h_utc = info.get("started_utc", "unknown") if info else "unknown"
            h_epoch = info.get("started_epoch") if info else None
            h_cmd = info.get("cmd", "") if info else ""
            elapsed = f"{max(0, now_epoch - int(h_epoch))}s" if isinstance(h_epoch, int) else "?"
            if isinstance(h_pid, int) and holder_gone(h_pid, h_epoch, now_epoch):
                # A descendant outside the stopped process group still holds the inherited hold fd.
                print(
                    f"  state: ORPHANED (holder pid {h_pid} is dead; the lock is still held) | "
                    f"owner={h_owner} | since={h_utc} | elapsed={elapsed}"
                )
                waiters = set()
                if queue_fd is not None:
                    for entry in queue_entries:
                        waiters.add((read_json_at(queue_fd, entry) or {}).get("pid"))
                print(f"  held by: {format_fd_holders(os.path.join(lock_root, hold_name), waiters)}")
            else:
                print(
                    f"  state: HELD (alive) | pid={h_pid} | owner={h_owner} | "
                    f"since={h_utc} | elapsed={elapsed}"
                )
            if h_cmd:
                print(f"  cmd: {h_cmd}")
        elif info is not None:
            h_pid = info.get("pid", "unknown")
            h_owner = info.get("owner", "unknown")
            h_utc = info.get("started_utc", "unknown")
            print(
                f"  state: STALE (dead holder; auto-reclaims on next run) | "
                f"pid={h_pid} | owner={h_owner} | since={h_utc}"
            )
        else:
            print("  state: FREE")

        if queue_entries and queue_fd is not None:
            print("  queue:")
            for idx, entry in enumerate(queue_entries, 1):
                tbusy = probe_flock_busy_at(queue_fd, entry)
                tinfo = read_json_at(queue_fd, entry) or {}
                wstate = "waiting" if tbusy is True else "stale"
                wpid = tinfo.get("pid", entry.split(".")[1] if "." in entry else "unknown")
                wowner = tinfo.get("owner", "unknown")
                wutc = tinfo.get("queued_utc", "unknown")
                print(f"    #{idx} [{wstate}] pid={wpid} owner={wowner} since={wutc}")
        return True
    finally:
        close_fd(queue_fd)


def cmd_status(args: list) -> int:
    if len(args) > 1:
        usage()
    filter_name = validate_name(args[0]) if args else ""
    lock_root = get_lock_root()

    host = socket.gethostname().split(".")[0] or "unknown"
    cpus = os.cpu_count() or "unknown"
    print(f"host: {host}")
    print(f"cpus: {cpus}")
    print(f"load: {format_load()}")
    print(f"disk: {format_disk()}")
    print(f"lock_dir: {lock_root}")

    if not os.path.lexists(lock_root):
        print("no active locks")
        return 0

    root_fd = open_verified_dir(lock_root, create=False)
    try:
        printed = False
        if filter_name:
            printed = print_lock_status(root_fd, lock_root, filter_name)
        else:
            names = set()
            try:
                for entry in os.listdir(root_fd):
                    for suffix in (".hold.lock", ".holder.json", ".queue"):
                        if entry.endswith(suffix):
                            base = entry[: -len(suffix)]
                            if base and NAME_RE.match(base) and base not in (".", ".."):
                                names.add(base)
            except OSError:
                pass
            for name in sorted(names):
                if print_lock_status(root_fd, lock_root, name):
                    printed = True

        if not printed:
            print("no active locks")
        return 0
    finally:
        close_fd(root_fd)


def main() -> int:
    if len(sys.argv) < 2:
        usage()
    subcmd = sys.argv[1]
    rest = sys.argv[2:]
    if subcmd == "run":
        return cmd_run(rest)
    if subcmd == "status":
        return cmd_status(rest)
    usage()
    return 2


if __name__ == "__main__":
    sys.exit(main())
