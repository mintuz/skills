import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = resolve(root, 'src/core/skills/host-lock/scripts/host-lock.sh');

function makeLockDir() {
  return mkdtempSync(resolve(tmpdir(), 'host-lock-test-'));
}

function lockEnv(lockDir) {
  return {
    ...process.env,
    AGENT_LOCK_DIR: lockDir,
    AGENT_LOCK_POLL_INTERVAL: '0.05',
  };
}

function spawnLock(args, lockDir) {
  return spawn('/bin/bash', [script, ...args], {
    env: lockEnv(lockDir),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function waitForExit(child) {
  return new Promise((resolveExit) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('close', (code, signal) => resolveExit({ code, signal, stdout, stderr }));
  });
}

function waitForProcessExit(child) {
  return new Promise((resolveExit) => {
    child.on('exit', (code, signal) => resolveExit({ code, signal }));
  });
}

async function waitUntil(predicate, timeoutMs = 5000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('Timed out waiting for condition');
}

function isHeldBy(lockDir, lockName, owner) {
  const out = execFileSync('/bin/bash', [script, 'status', lockName], {
    env: lockEnv(lockDir),
    encoding: 'utf8',
  });
  return out.includes(owner) && out.includes('HELD');
}

test('runs a command, preserves exit code, and releases lock while keeping lock root', (t) => {
  const lockDir = makeLockDir();
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));

  const out = execFileSync(
    '/bin/bash',
    [script, 'run', 'heavy', 'session-a', '--', '/bin/sh', '-c', 'printf hello'],
    { env: lockEnv(lockDir), encoding: 'utf8' },
  );
  assert.equal(out, 'hello');
  assert.equal(existsSync(lockDir), true);
  assert.match(
    execFileSync('/bin/bash', [script, 'status'], { env: lockEnv(lockDir), encoding: 'utf8' }),
    /no active locks/i,
  );

  let status = 0;
  try {
    execFileSync(
      '/bin/bash',
      [script, 'run', 'heavy', 'session-a', '--', '/bin/sh', '-c', 'exit 42'],
      { env: lockEnv(lockDir), stdio: 'pipe' },
    );
  } catch (err) {
    status = err.status;
  }
  assert.equal(status, 42);
  assert.match(
    execFileSync('/bin/bash', [script, 'status'], { env: lockEnv(lockDir), encoding: 'utf8' }),
    /no active locks/i,
  );
});

test('enforces mutual exclusion and strict FIFO order across concurrent waiters', async (t) => {
  const lockDir = makeLockDir();
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));
  const logFile = resolve(lockDir, 'events.log');
  const gateFile = resolve(lockDir, 'release-a.gate');

  const pA = spawnLock(
    [
      'run',
      'heavy',
      'A',
      '--wait',
      '10',
      '--',
      '/bin/sh',
      '-c',
      'echo "start:A" >> "$1"; until [ -f "$2" ]; do sleep 0.02; done; echo "end:A" >> "$1"',
      '--',
      logFile,
      gateFile,
    ],
    lockDir,
  );
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'A'));

  const runJob = (owner) => spawnLock(
    [
      'run',
      'heavy',
      owner,
      '--wait',
      '10',
      '--',
      '/bin/sh',
      '-c',
      `echo "start:${owner}" >> "$1"; sleep 0.05; echo "end:${owner}" >> "$1"`,
      '--',
      logFile,
    ],
    lockDir,
  );

  const pB = runJob('B');
  await waitUntil(() => {
    const out = execFileSync('/bin/bash', [script, 'status', 'heavy'], { env: lockEnv(lockDir), encoding: 'utf8' });
    return out.includes('owner=B');
  });

  const pC = runJob('C');
  await waitUntil(() => {
    const out = execFileSync('/bin/bash', [script, 'status', 'heavy'], { env: lockEnv(lockDir), encoding: 'utf8' });
    return out.includes('owner=C');
  });

  const pD = runJob('D');
  await waitUntil(() => {
    const out = execFileSync('/bin/bash', [script, 'status', 'heavy'], { env: lockEnv(lockDir), encoding: 'utf8' });
    return out.includes('owner=D');
  });

  writeFileSync(gateFile, 'go\n');
  const results = await Promise.all([waitForExit(pA), waitForExit(pB), waitForExit(pC), waitForExit(pD)]);
  for (const res of results) {
    assert.equal(res.code, 0, `Unexpected exit ${res.code}: ${res.stderr}`);
  }

  const lines = readFileSync(logFile, 'utf8').trim().split('\n');
  assert.deepEqual(lines, [
    'start:A',
    'end:A',
    'start:B',
    'end:B',
    'start:C',
    'end:C',
    'start:D',
    'end:D',
  ]);
});

test('exits 75 on wait timeout without disturbing active holder or leaving queue entry', async (t) => {
  const lockDir = makeLockDir();
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));

  const holder = spawnLock(['run', 'heavy', 'holder-1', '--', 'sleep', '1.5'], lockDir);
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'holder-1'));

  const waiter = spawnLock(['run', 'heavy', 'waiter-1', '--wait', '0', '--', 'echo', 'should-not-run'], lockDir);
  const waiterRes = await waitForExit(waiter);

  assert.equal(waiterRes.code, 75);
  assert.match(waiterRes.stderr, /holder-1/);
  assert.equal(waiterRes.stdout, '');
  assert.equal(isHeldBy(lockDir, 'heavy', 'holder-1'), true);

  const statusAfterTimeout = execFileSync('/bin/bash', [script, 'status', 'heavy'], {
    env: lockEnv(lockDir),
    encoding: 'utf8',
  });
  assert.doesNotMatch(statusAfterTimeout, /waiter-1/);

  const holderRes = await waitForExit(holder);
  assert.equal(holderRes.code, 0);
});

test('retains lock across wrapper SIGKILL while workload runs, then auto-reclaims once workload exits and tolerates corrupt metadata', async (t) => {
  const lockDir = makeLockDir();
  const childPidFile = resolve(lockDir, 'doomed.pid');
  t.after(() => {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    rmSync(lockDir, { recursive: true, force: true });
  });

  const doomed = spawnLock(
    ['run', 'heavy', 'crashed-session', '--', '/bin/sh', '-c', 'echo $$ > "$1"; exec sleep 30', '--', childPidFile],
    lockDir,
  );
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'crashed-session') && existsSync(childPidFile) && readFileSync(childPidFile, 'utf8').trim().length > 0);
  const workloadPid = Number(readFileSync(childPidFile, 'utf8').trim());

  // Kill wrapper only: surviving workload still owns the inherited hold fd, so no overlap is allowed.
  doomed.kill('SIGKILL');
  await waitForProcessExit(doomed);

  const overlapAttempt = await waitForExit(
    spawnLock(['run', 'heavy', 'impatient', '--wait', '0', '--', 'printf', 'overlap'], lockDir),
  );
  assert.equal(overlapAttempt.code, 75, 'replacement job overlapped surviving workload after wrapper SIGKILL');
  assert.equal(overlapAttempt.stdout, '');

  // Corrupt holder metadata, then stop the surviving workload: next run must reclaim automatically.
  writeFileSync(resolve(lockDir, 'heavy.holder.json'), '');
  process.kill(workloadPid, 'SIGKILL');
  await waitUntil(() => {
    try { process.kill(workloadPid, 0); return false; } catch { return true; }
  });

  const out = execFileSync(
    '/bin/bash',
    [script, 'run', 'heavy', 'fresh-session', '--wait', '2', '--', 'printf', 'recovered'],
    { env: lockEnv(lockDir), encoding: 'utf8' },
  );
  assert.equal(out, 'recovered');
});

test('stops background descendants when the command exits, before a queued job starts', async (t) => {
  const lockDir = makeLockDir();
  const childPidFile = resolve(lockDir, 'bg.pid');
  t.after(() => {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    rmSync(lockDir, { recursive: true, force: true });
  });

  // A leftover background child (for example a watchdog sleep) must not keep the lock after the command
  // ends, and the next job must not start while that child still runs.
  const parent = spawnLock(
    ['run', 'heavy', 'early-parent', '--', '/bin/sh', '-c', 'sleep 30 >/dev/null 2>&1 & echo $! > "$1"; sleep 1', '--', childPidFile],
    lockDir,
  );
  await waitUntil(() => existsSync(childPidFile) && readFileSync(childPidFile, 'utf8').trim().length > 0);
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'early-parent'));
  const contender = waitForExit(spawnLock(
    ['run', 'heavy', 'next-job', '--wait', '10', '--', '/bin/sh', '-c', 'kill -0 "$(cat "$1")" 2>/dev/null && printf overlap || printf clean', '--', childPidFile],
    lockDir,
  ));
  const parentRes = await waitForProcessExit(parent);
  assert.equal(parentRes.code, 0);
  const next = await contender;
  assert.equal(next.code, 0, next.stderr);
  assert.equal(next.stdout, 'clean', 'the next job started while the old background child still ran');
});

test('still stops background descendants when ps fails', async (t) => {
  const lockDir = makeLockDir();
  const childPidFile = resolve(lockDir, 'bg.pid');
  const bin = resolve(lockDir, 'bin');
  mkdirSync(bin);
  writeFileSync(resolve(bin, 'ps'), '#!/bin/sh\nexit 1\n');
  chmodSync(resolve(bin, 'ps'), 0o755);
  t.after(() => {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    rmSync(lockDir, { recursive: true, force: true });
  });

  // An unknown process group must be cleaned up as if it still had members.
  const res = await waitForExit(spawn('/bin/bash', [script, 'run', 'heavy', 'no-ps', '--', '/bin/sh', '-c', 'sleep 30 >/dev/null 2>&1 & echo $! > "$1"', '--', childPidFile], {
    env: { ...lockEnv(lockDir), AGENT_LOCK_KILL_GRACE: '0.3', PATH: `${bin}:${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  assert.equal(res.code, 0, res.stderr);
  const bgPid = Number(readFileSync(childPidFile, 'utf8').trim());
  assert.throws(() => process.kill(bgPid, 0), 'background descendant survived when ps failed');
});

test('status still reports a live holder when ps and lsof fail', async (t) => {
  const lockDir = makeLockDir();
  const bin = resolve(lockDir, 'bin');
  mkdirSync(bin);
  for (const tool of ['lsof', 'ps']) {
    writeFileSync(resolve(bin, tool), '#!/bin/sh\nexit 2\n');
    chmodSync(resolve(bin, tool), 0o755);
  }
  const holder = spawnLock(['run', 'heavy', 'live-holder', '--', 'sleep', '30'], lockDir);
  t.after(() => {
    holder.kill('SIGTERM');
    rmSync(lockDir, { recursive: true, force: true });
  });
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'live-holder'));
  const out = execFileSync('/bin/bash', [script, 'status', 'heavy'], {
    env: { ...lockEnv(lockDir), PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.match(out, /state: HELD \(alive\) \| pid=\d+ \| owner=live-holder/);
});

test('--max-hold escalates to SIGKILL for a descendant that ignores SIGTERM, even when ps fails', async (t) => {
  const lockDir = makeLockDir();
  const childPidFile = resolve(lockDir, 'stubborn.pid');
  const bin = resolve(lockDir, 'bin');
  mkdirSync(bin);
  writeFileSync(resolve(bin, 'ps'), '#!/bin/sh\nexit 1\n');
  chmodSync(resolve(bin, 'ps'), 0o755);
  t.after(() => {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    rmSync(lockDir, { recursive: true, force: true });
  });

  const res = await waitForExit(spawn('/bin/bash', [script, 'run', 'heavy', 'stubborn', '--max-hold', '1', '--', '/bin/sh', '-c', '(trap "" TERM; exec sleep 30) >/dev/null 2>&1 & echo $! > "$1"; wait', '--', childPidFile], {
    env: { ...lockEnv(lockDir), AGENT_LOCK_KILL_GRACE: '0.3', PATH: `${bin}:${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  assert.equal(res.code, 124, res.stderr);
  const childPid = Number(readFileSync(childPidFile, 'utf8').trim());
  await waitUntil(() => { try { process.kill(childPid, 0); return false; } catch { return true; } }, 3000);
});

test('retains lock on SIGTERM if an escaped-session descendant survives', async (t) => {
  const lockDir = makeLockDir();
  const childPidFile = resolve(lockDir, 'escaped.pid');
  t.after(() => {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    rmSync(lockDir, { recursive: true, force: true });
  });

  // Spawn a descendant in its own new session (escaping the child's process group) that inherits hold_fd.
  const holder = spawnLock(
    [
      'run',
      'heavy',
      'escaped-tree',
      '--',
      '/bin/sh',
      '-c',
      'python3 -I -c "import os, subprocess, sys, time; p = subprocess.Popen([\'sleep\', \'30\'], start_new_session=True, close_fds=False); open(sys.argv[1], \'w\').write(str(p.pid)); time.sleep(30)" "$1"',
      '--',
      childPidFile,
    ],
    lockDir,
  );
  await waitUntil(() => existsSync(childPidFile) && readFileSync(childPidFile, 'utf8').trim().length > 0);
  const escapedPid = Number(readFileSync(childPidFile, 'utf8').trim());

  holder.kill('SIGTERM');
  const termRes = await waitForProcessExit(holder);
  assert.notEqual(termRes.code, 0);

  // Because escapedPid inherited hold_fd, the kernel keeps the lock held while escapedPid lives.
  const blocked = await waitForExit(
    spawnLock(['run', 'heavy', 'must-wait', '--wait', '0', '--', 'printf', 'bad'], lockDir),
  );
  assert.equal(blocked.code, 75, 'lock released while escaped descendant still survived');

  process.kill(escapedPid, 'SIGKILL');
  await waitUntil(() => {
    try { process.kill(escapedPid, 0); return false; } catch { return true; }
  });

  const recovered = execFileSync(
    '/bin/bash',
    [script, 'run', 'heavy', 'after-escape', '--wait', '2', '--', 'printf', 'ok'],
    { env: lockEnv(lockDir), encoding: 'utf8' },
  );
  assert.equal(recovered, 'ok');
});

test('status reports ORPHANED with the pids that hold the lock after the holder exits', async (t) => {
  const lockDir = makeLockDir();
  const childPidFile = resolve(lockDir, 'escaped.pid');
  t.after(() => {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    rmSync(lockDir, { recursive: true, force: true });
  });

  // An escaped-session descendant outlives the process-group cleanup and keeps the inherited hold fd.
  execFileSync(
    '/bin/bash',
    [
      script, 'run', 'heavy', 'claude/orphan-maker', '--', '/bin/sh', '-c',
      'python3 -I -c "import subprocess, sys; p = subprocess.Popen([\'sleep\', \'30\'], start_new_session=True, close_fds=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); open(sys.argv[1], \'w\').write(str(p.pid))" "$1"',
      '--', childPidFile,
    ],
    { env: lockEnv(lockDir) },
  );
  const escapedPid = Number(readFileSync(childPidFile, 'utf8').trim());

  const status = execFileSync('/bin/bash', [script, 'status', 'heavy'], { env: lockEnv(lockDir), encoding: 'utf8' });
  assert.doesNotMatch(status, /HELD \(alive\)/);
  assert.match(
    status,
    new RegExp(`state: ORPHANED \\(holder pid \\d+ is dead; the lock is still held\\) \\| owner=claude/orphan-maker .*\\n  held by: ${escapedPid}\\b`),
  );
});

test('--max-hold stops the command and its group, exits 124 and releases the lock', async (t) => {
  const lockDir = makeLockDir();
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));

  const started = Date.now();
  const childPidFile = resolve(lockDir, 'capped-child.pid');
  const res = await waitForExit(spawn('/bin/bash', [script, 'run', 'heavy', 'capped', '--wait', '5', '--max-hold', '1', '--', '/bin/sh', '-c', 'sleep 30 & echo $! > "$1"; wait', '--', childPidFile], {
    env: { ...lockEnv(lockDir), AGENT_LOCK_KILL_GRACE: '0.5' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  assert.equal(res.code, 124);
  const childPid = Number(readFileSync(childPidFile, 'utf8').trim());
  assert.throws(() => process.kill(childPid, 0), 'max-hold left a descendant of the command running');
  assert.match(res.stderr, /host-lock: heavy hold exceeded --max-hold 1s; stopped the command/);
  assert.ok(Date.now() - started < 5000, 'max-hold did not stop the command promptly');

  const next = execFileSync(
    '/bin/bash',
    [script, 'run', 'heavy', 'after-cap', '--max-hold', '5', '--wait', '0', '--', 'printf', 'ok'],
    { env: lockEnv(lockDir), encoding: 'utf8' },
  );
  assert.equal(next, 'ok');
});

test('SIGTERM stops grandchild processes before releasing lock', async (t) => {
  const lockDir = makeLockDir();
  const childPidFile = resolve(lockDir, 'grandchild.pid');
  t.after(() => {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    rmSync(lockDir, { recursive: true, force: true });
  });

  const holder = spawnLock(
    [
      'run',
      'heavy',
      'term-tree',
      '--',
      '/bin/sh',
      '-c',
      'sleep 30 & echo $! > "$1"; wait',
      '--',
      childPidFile,
    ],
    lockDir,
  );
  await waitUntil(() => existsSync(childPidFile) && readFileSync(childPidFile, 'utf8').trim().length > 0);
  const grandchildPid = Number(readFileSync(childPidFile, 'utf8').trim());

  const started = Date.now();
  holder.kill('SIGTERM');
  const termRes = await waitForProcessExit(holder);
  const elapsedMs = Date.now() - started;

  assert.notEqual(termRes.code, 0);
  assert.ok(elapsedMs < 3000, `SIGTERM took ${elapsedMs}ms instead of terminating promptly`);

  let grandchildAlive = true;
  try {
    process.kill(grandchildPid, 0);
  } catch {
    grandchildAlive = false;
  }
  assert.equal(grandchildAlive, false, `grandchild PID ${grandchildPid} survived SIGTERM`);

  const nextOut = execFileSync(
    '/bin/bash',
    [script, 'run', 'heavy', 'next-session', '--wait', '1', '--', 'printf', 'acquired'],
    { env: lockEnv(lockDir), encoding: 'utf8' },
  );
  assert.equal(nextOut, 'acquired');
});

test('SIGINT interrupts the protected workload promptly and releases lock', async (t) => {
  const lockDir = makeLockDir();
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));

  const holder = spawnLock(['run', 'heavy', 'int-session', '--', 'sleep', '10'], lockDir);
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'int-session'));

  const started = Date.now();
  holder.kill('SIGINT');
  const intRes = await waitForProcessExit(holder);
  const elapsedMs = Date.now() - started;

  assert.notEqual(intRes.code, 0);
  assert.ok(elapsedMs < 3000, `SIGINT took ${elapsedMs}ms instead of interrupting sleep promptly`);

  const nextOut = execFileSync(
    '/bin/bash',
    [script, 'run', 'heavy', 'after-int', '--wait', '1', '--', 'printf', 'ok'],
    { env: lockEnv(lockDir), encoding: 'utf8' },
  );
  assert.equal(nextOut, 'ok');
});

test('enforces wait deadline without oversleeping or hanging on blocked meta lock', async (t) => {
  const lockDir = makeLockDir();
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));
  const gateFile = resolve(lockDir, 'release-holder.gate');

  const holder = spawnLock(
    ['run', 'heavy', 'slow-holder', '--', '/bin/sh', '-c', 'until [ -f "$1" ]; do sleep 0.02; done', '--', gateFile],
    lockDir,
  );
  t.after(() => { try { writeFileSync(gateFile, 'go\n'); } catch {} });
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'slow-holder'));

  // Poll interval (5s) >> --wait (1s): waiter must NOT oversleep to 5s or acquire after holder releases at 2.5s.
  const started = Date.now();
  const waiter = spawn('/bin/bash', [script, 'run', 'heavy', 'bounded-waiter', '--wait', '1', '--', 'echo', 'late'], {
    env: { ...process.env, AGENT_LOCK_DIR: lockDir, AGENT_LOCK_POLL_INTERVAL: '5' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const releaseTimer = setTimeout(() => { try { writeFileSync(gateFile, 'go\n'); } catch {} }, 2500);
  t.after(() => clearTimeout(releaseTimer));

  const waiterRes = await waitForExit(waiter);
  const elapsedMs = Date.now() - started;

  assert.equal(waiterRes.code, 75, `expected timeout 75, got ${waiterRes.code} stdout=${waiterRes.stdout}`);
  assert.equal(waiterRes.stdout, '');
  assert.ok(elapsedMs < 3500, `waiter overslept toward 5s poll interval (${elapsedMs}ms)`);

  writeFileSync(gateFile, 'go\n');
  await waitForExit(holder);

  // Also prove --wait 0 returns 75 immediately when heavy.meta.lock itself is held by a live blocker.
  const metaBlocker = spawn(
    '/bin/sh',
    [
      '-c',
      'exec python3 -I -c \'import fcntl, os, sys, time; fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600); fcntl.flock(fd, fcntl.LOCK_EX); print("ready", flush=True); time.sleep(5)\' "$1"',
      '--',
      resolve(lockDir, 'heavy.meta.lock'),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => { try { metaBlocker.kill('SIGKILL'); } catch {} });
  await new Promise((resolveReady, rejectReady) => {
    metaBlocker.stdout.once('data', resolveReady);
    metaBlocker.once('exit', () => rejectReady(new Error('meta blocker exited early')));
  });

  const metaStart = Date.now();
  const metaWaiter = spawnLock(['run', 'heavy', 'nonblocking', '--wait', '0', '--', 'echo', 'nope'], lockDir);
  const metaRes = await waitForExit(metaWaiter);
  assert.equal(metaRes.code, 75);
  assert.ok(Date.now() - metaStart < 1000, 'nonblocking waiter hung on blocked meta lock');

  // Also prove delayed enqueue past --wait 1 does not acquire after meta lock releases at 1.3s.
  const delayedMetaBlocker = spawn(
    '/bin/sh',
    [
      '-c',
      'exec python3 -I -c \'import fcntl, os, sys, time; fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600); fcntl.flock(fd, fcntl.LOCK_EX); print("ready", flush=True); time.sleep(1.3)\' "$1"',
      '--',
      resolve(lockDir, 'heavy.meta.lock'),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => { try { delayedMetaBlocker.kill('SIGKILL'); } catch {} });
  metaBlocker.kill('SIGKILL');
  await waitForProcessExit(metaBlocker);
  await new Promise((resolveReady, rejectReady) => {
    delayedMetaBlocker.stdout.once('data', resolveReady);
    delayedMetaBlocker.once('exit', () => rejectReady(new Error('delayed meta blocker exited early')));
  });

  const delayedWaiter = spawnLock(['run', 'heavy', 'delayed-waiter', '--wait', '1', '--', 'echo', 'should-not-run'], lockDir);
  const delayedRes = await waitForExit(delayedWaiter);
  assert.equal(delayedRes.code, 75, `delayed waiter acquired past deadline: stdout=${delayedRes.stdout}`);
  assert.equal(delayedRes.stdout, '');
  await waitForProcessExit(delayedMetaBlocker);
});

test('handles simultaneous contenders reclaiming after SIGKILL without overlap with old or new workloads', async (t) => {
  const lockDir = makeLockDir();
  const logFile = resolve(lockDir, 'storm.log');
  const childPidFile = resolve(lockDir, 'storm-doomed.pid');
  t.after(() => {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    rmSync(lockDir, { recursive: true, force: true });
  });

  const doomed = spawnLock(
    ['run', 'heavy', 'doomed', '--', '/bin/sh', '-c', 'echo $$ > "$1"; echo "start:doomed" >> "$2"; sleep 0.6; echo "end:doomed" >> "$2"', '--', childPidFile, logFile],
    lockDir,
  );
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'doomed') && existsSync(childPidFile) && readFileSync(childPidFile, 'utf8').trim().length > 0);

  const contenders = ['c1', 'c2', 'c3', 'c4', 'c5'].map((name) => spawnLock(
    [
      'run',
      'heavy',
      name,
      '--wait',
      '10',
      '--',
      '/bin/sh',
      '-c',
      `echo "start:${name}" >> "$1"; sleep 0.05; echo "end:${name}" >> "$1"`,
      '--',
      logFile,
    ],
    lockDir,
  ));
  await new Promise((r) => setTimeout(r, 150));
  // SIGKILL wrapper while doomed's sleep 0.6 is still running; contenders must wait for doomed to finish too.
  doomed.kill('SIGKILL');
  await waitForProcessExit(doomed);

  const results = await Promise.all(contenders.map(waitForExit));
  for (const res of results) {
    assert.equal(res.code, 0, `contender failed: ${res.stderr}`);
  }

  const lines = readFileSync(logFile, 'utf8').trim().split('\n');
  assert.equal(lines.length, 12);
  assert.equal(lines[0], 'start:doomed');
  assert.equal(lines[1], 'end:doomed');
  for (let i = 0; i < lines.length; i += 2) {
    assert.match(lines[i], /^start:/);
    const id = lines[i].slice('start:'.length);
    assert.equal(lines[i + 1], `end:${id}`, `overlap detected at ${i}: ${lines[i]} / ${lines[i + 1]}`);
  }
});

test('rejects symlink lock root (including trailing slash and dot spellings) and fails closed on untrusted directory mode', (t) => {
  const base = makeLockDir();
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const realTarget = resolve(base, 'real-dir');
  mkdirSync(realTarget, { mode: 0o700 });
  const symRoot = resolve(base, 'sym-root');
  symlinkSync(realTarget, symRoot);

  for (const variant of [symRoot, `${symRoot}/`, `${symRoot}/.`]) {
    let symCode = 0;
    try {
      execFileSync('/bin/bash', [script, 'run', 'heavy', 'sym-test', '--wait', '0', '--', 'true'], {
        env: lockEnv(variant),
        stdio: 'pipe',
      });
    } catch (err) {
      symCode = err.status;
    }
    assert.equal(symCode, 1, `symlink lock root variant '${variant}' must be rejected`);
  }

  // Pre-created world-writable directory rejected by status (read-only) and tightened by run only when owned by self.
  const openDir = resolve(base, 'open-dir');
  mkdirSync(openDir, { mode: 0o777 });
  chmodSync(openDir, 0o777);
  let statusCode = 0;
  try {
    execFileSync('/bin/bash', [script, 'status'], { env: lockEnv(openDir), stdio: 'pipe' });
  } catch (err) {
    statusCode = err.status;
  }
  assert.equal(statusCode, 1, 'status must reject group/world-accessible lock root');
});

test('cleanup leaves holder metadata untouched when meta lock is unavailable', async (t) => {
  const lockDir = makeLockDir();
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));
  const gateFile = resolve(lockDir, 'finish.gate');

  const holder = spawnLock(
    ['run', 'heavy', 'meta-busy-owner', '--', '/bin/sh', '-c', 'until [ -f "$1" ]; do sleep 0.02; done', '--', gateFile],
    lockDir,
  );
  t.after(() => { try { writeFileSync(gateFile, 'go\n'); } catch {} });
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'meta-busy-owner'));

  // Hold heavy.meta.lock across the holder's 2s cleanup timeout so got_meta is false.
  const metaBlocker = spawn(
    '/bin/sh',
    [
      '-c',
      'exec python3 -I -c \'import fcntl, os, sys, time; fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600); fcntl.flock(fd, fcntl.LOCK_EX); print("ready", flush=True); time.sleep(4)\' "$1"',
      '--',
      resolve(lockDir, 'heavy.meta.lock'),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => { try { metaBlocker.kill('SIGKILL'); } catch {} });
  await new Promise((resolveReady, rejectReady) => {
    metaBlocker.stdout.once('data', resolveReady);
    metaBlocker.once('exit', () => rejectReady(new Error('meta blocker exited early')));
  });

  writeFileSync(gateFile, 'go\n');
  const holderRes = await waitForExit(holder);
  assert.equal(holderRes.code, 0);
  // Metadata must NOT have been deleted without owning meta_fd.
  assert.equal(existsSync(resolve(lockDir, 'heavy.holder.json')), true);

  metaBlocker.kill('SIGKILL');
  await waitForProcessExit(metaBlocker);

  // Subsequent run must still reclaim cleanly and overwrite stale metadata.
  const nextOut = execFileSync(
    '/bin/bash',
    [script, 'run', 'heavy', 'next-owner', '--wait', '2', '--', 'printf', 'ok'],
    { env: lockEnv(lockDir), encoding: 'utf8' },
  );
  assert.equal(nextOut, 'ok');
});

test('concurrent status probes do not break ticket publication during enqueueing', async (t) => {
  const lockDir = makeLockDir();
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));

  let stopProbing = false;
  const probeLoop = (async () => {
    while (!stopProbing) {
      const res = await waitForExit(spawnLock(['status'], lockDir));
      assert.equal(res.code, 0, `status probe failed: ${res.stderr}`);
    }
  })();

  const jobs = ['j1', 'j2', 'j3', 'j4', 'j5', 'j6'].map((name) => spawnLock(
    ['run', 'heavy', name, '--wait', '10', '--', 'sleep', '0.02'],
    lockDir,
  ));
  const results = await Promise.all(jobs.map(waitForExit));
  stopProbing = true;
  await probeLoop;

  for (const res of results) {
    assert.equal(res.code, 0, `waiter failed under concurrent status probes: ${res.stderr}`);
  }
});

test('status reports host summary, active holder, queue, and rejects bad usage with exit 2', async (t) => {
  const lockDir = makeLockDir();
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));

  const idleOut = execFileSync('/bin/bash', [script, 'status'], { env: lockEnv(lockDir), encoding: 'utf8' });
  assert.match(idleOut, /lock_dir:/);
  assert.match(idleOut, /no active locks/i);

  const holder = spawnLock(['run', 'heavy', 'pkg-owner', '--', 'sleep', '1.5'], lockDir);
  await waitUntil(() => isHeldBy(lockDir, 'heavy', 'pkg-owner'));
  const waiter = spawnLock(['run', 'heavy', 'pkg-waiter', '--wait', '5', '--', 'true'], lockDir);
  await waitUntil(() => {
    const out = execFileSync('/bin/bash', [script, 'status', 'heavy'], { env: lockEnv(lockDir), encoding: 'utf8' });
    return out.includes('pkg-waiter');
  });

  const busyOut = execFileSync('/bin/bash', [script, 'status', 'heavy'], { env: lockEnv(lockDir), encoding: 'utf8' });
  assert.match(busyOut, /heavy/);
  assert.match(busyOut, /pkg-owner/);
  assert.match(busyOut, /pkg-waiter/);

  await Promise.all([waitForExit(holder), waitForExit(waiter)]);

  let badCode = 0;
  try {
    execFileSync('/bin/bash', [script, 'run', '../escape', 'bad', '--', 'true'], {
      env: lockEnv(lockDir),
      stdio: 'pipe',
    });
  } catch (err) {
    badCode = err.status;
  }
  assert.equal(badCode, 2);
});
