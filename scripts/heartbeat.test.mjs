import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const heartbeat = resolve(root, 'src/core/skills/heartbeat/scripts/heartbeat.py');
const hostLock = resolve(root, 'src/core/skills/host-lock/scripts/host-lock.sh');

function session(config) {
  const dir = mkdtempSync(resolve(tmpdir(), 'heartbeat-test-'));
  const lockDir = resolve(dir, 'locks');
  mkdirSync(lockDir, { mode: 0o700 });
  writeFileSync(resolve(dir, 'heartbeat.json'), JSON.stringify({ lock_dir: lockDir, disk_gib: 0, load_per_cpu: 1e9, ...config }));
  return { dir, lockDir, config: resolve(dir, 'heartbeat.json') };
}

function run(mode, configPath, ...args) {
  const r = spawnSync('python3', ['-I', heartbeat, mode, configPath, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout };
}

function write(path, text, minutesAgo = 0) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  const t = Date.now() / 1000 - minutesAgo * 60;
  utimesSync(path, t, t);
}

// Runs a hold that leaves `argv` running in its own session, holding the inherited lock fd. Returns its pid.
function leave(s, env, owner, argv) {
  const pidFile = resolve(s.dir, 'left.pid');
  const py = 'import subprocess, sys; p = subprocess.Popen(sys.argv[2:], start_new_session=True, close_fds=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); open(sys.argv[1], "w").write(str(p.pid))';
  execFileSync('bash', [hostLock, 'run', 'heavy', owner, '--', 'python3', '-I', '-c', py, pidFile, ...argv], { env });
  return Number(readFileSync(pidFile, 'utf8'));
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a clean session exits 0 and writes a status line', () => {
  const s = session({ units: { a: { logs: ['progress/a.log'], lock_owners: ['claude/a'], nudge: 'agent-a' } } });
  write(resolve(s.dir, 'progress/a.log'), 'step 1\n');
  const r = run('check', s.config);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out.trim(), '');
  assert.match(readFileSync(resolve(s.dir, 'status.log'), 'utf8'), /lock free 0 min, queue 0 \| .* \| a log 0 min, lock job no/);
});

test('reports a lost run, a stalled unit and a unit with no progress log', () => {
  const s = session({
    units: {
      a: { logs: ['progress/a.log'], lock_owners: ['claude/a'], hold_logs: ['results/a/*.log'], nudge: 'agent-a' },
      b: { logs: ['progress/b*.log'], lock_owners: ['claude/b'], nudge: 'agent-b' },
    },
  });
  write(resolve(s.dir, 'progress/a.log'), 'queued hold\n', 180);
  write(resolve(s.dir, 'results/a/hold-1.log'), 'host-lock: heavy busy after 7200s\nexit=75\n', 60);
  write(resolve(s.dir, 'results/a/hold-0.log'), 'exit=75\n', 240);
  const r = run('check', s.config);
  assert.equal(r.code, 1);
  assert.match(r.out, /^LOSTRUN a results\/a\/hold-1\.log ended with exit 75 .* nudge agent-a$/m);
  assert.doesNotMatch(r.out, /hold-0\.log/);
  assert.match(r.out, /^STALL a progress silent 180 min, no lock job; nudge agent-a$/m);
  assert.match(r.out, /^CONFIG b matches no progress log$/m);
});

for (const [name, owner, argv, shown, whose] of [
  ['an idle sleep of this session', 'claude/story', ['sleep', '60'], 'sleep 60', "this session's hold"],
  ['a non-sleep process of this session', 'claude/story', ['perl', '-e', 'sleep 60'], 'perl -e sleep 60', "this session's hold"],
  ["another session's idle sleep", 'codex/other', ['sleep', '61'], 'sleep 61', "another session's hold"],
]) {
  test(`reports, but does not kill, ${name} that outlives its holder`, () => {
    const s = session({ units: { story: { logs: ['progress/*.log'], lock_owners: ['claude/story'] } } });
    write(resolve(s.dir, 'progress/story.log'), 'x\n');
    const child = leave(s, { ...process.env, AGENT_LOCK_DIR: s.lockDir }, owner, argv);
    try {
      const r = run('check', s.config);
      assert.match(r.out, new RegExp(`^ORPHANLOCK holder \\d+ \\(${owner}, ${whose}\\) is dead, 0 min; pid ${child} '${shown}' still holds the lock file$`, 'm'));
      assert.match(execFileSync('bash', [hostLock, 'status', 'heavy'], { env: { ...process.env, AGENT_LOCK_DIR: s.lockDir }, encoding: 'utf8' }), new RegExp(`state: ORPHANED[\\s\\S]*held by: ${child} `));
      assert.ok(alive(child));
    } finally {
      process.kill(child);
    }
  });
}

test('reports only stale until-loops that carry the session marker, and kills none', async () => {
  const marker = `/tmp/hb-marker-${process.pid}`;
  const s = session({ session_marker: marker, stale_wait_hours: 0 });
  const loop = (tag) => spawn('bash', ['-c', `until false; do sleep 1; done # ${tag}`], { stdio: 'ignore' });
  const mine = loop(marker);
  const other = loop('/tmp/other-session');
  const monitor = spawn('bash', ['-c', `while true; do sleep 1; done # ${marker}`], { stdio: 'ignore' });
  const self = loop(`${marker} heartbeat.py`);
  try {
    await sleep(1500);
    const r = run('check', s.config);
    assert.deepEqual(r.out.match(/^STALEWAIT pid \d+/gm), [`STALEWAIT pid ${mine.pid}`]);
    for (const p of [mine, other, monitor, self]) assert.ok(alive(p.pid), `pid ${p.pid} must survive`);
  } finally {
    for (const p of [mine, other, monitor, self]) if (alive(p.pid)) process.kill(p.pid);
  }
});

test('watch wakes once per finding, then stays quiet until the repeat interval', () => {
  const s = session({ units: { a: { logs: ['progress/a.log'], lock_owners: ['claude/a'], nudge: 'agent-a' } } });
  write(resolve(s.dir, 'progress/a.log'), 'x\n', 120);
  const first = run('watch', s.config, '--interval', '0.1', '--max-minutes', '0.01');
  assert.equal(first.code, 1);
  assert.match(first.out, /^STALL a .* \[report 1\]$/m);
  const second = run('watch', s.config, '--interval', '0.1', '--max-minutes', '0.01');
  assert.equal(second.code, 0);
  assert.equal(second.out.trim(), 'QUIET');
  write(resolve(s.dir, 'progress/a.log'), 'x\ny\n');
  assert.equal(run('watch', s.config, '--interval', '0.1', '--max-minutes', '0.01').code, 0);
  assert.deepEqual(JSON.parse(readFileSync(resolve(s.dir, 'state.json'), 'utf8')), {});
  assert.ok(existsSync(resolve(s.dir, 'status.log')));
});

test('without lsof, reports CONFIG and does not call the holder\'s unit idle', () => {
  const s = session({ units: { a: { logs: ['progress/a.log'], lock_owners: ['claude/a'] } } });
  write(resolve(s.dir, 'progress/a.log'), 'x\n', 120);
  writeFileSync(resolve(s.lockDir, 'heavy.hold.lock'), '');
  writeFileSync(resolve(s.lockDir, 'heavy.holder.json'), JSON.stringify({ pid: process.pid, owner: 'claude/a', started_epoch: Math.floor(Date.now() / 1000) }));
  const bin = resolve(s.dir, 'bin');
  mkdirSync(bin);
  symlinkSync(execFileSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).trim(), resolve(bin, 'ps'));
  // The real interpreter, not a version-manager shim that needs the full environment.
  const python = execFileSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  const r = spawnSync(python, ['-I', heartbeat, 'check', s.config], { encoding: 'utf8', env: { PATH: bin } });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^CONFIG lsof missing, failed or hung: lock checks skipped$/m);
  assert.doesNotMatch(r.stdout, /STALL|LOSTRUN/);
});

test('a queue ticket nobody locks does not count as a queued job', () => {
  const s = session({ units: { a: { logs: ['progress/a.log'], lock_owners: ['claude/a'], nudge: 'agent-a' } } });
  write(resolve(s.dir, 'progress/a.log'), 'x\n', 120);
  mkdirSync(resolve(s.lockDir, 'heavy.queue'));
  writeFileSync(resolve(s.lockDir, 'heavy.queue', '000001.99999.ticket'), JSON.stringify({ pid: 99999, owner: 'claude/a' }));
  assert.match(run('check', s.config).out, /^STALL a progress silent 120 min, no lock job; nudge agent-a$/m);
});

test('LOSTRUN reads only the final exit record of a hold log', () => {
  const s = session({ units: { a: { logs: ['progress/a.log'], lock_owners: ['claude/a'], hold_logs: ['holds/*.log'] } } });
  write(resolve(s.dir, 'progress/a.log'), 'x\n', 30);
  write(resolve(s.dir, 'holds/750.log'), 'exit=750\n');
  write(resolve(s.dir, 'holds/retried.log'), 'exit=75\nretry\nexit=0\n');
  write(resolve(s.dir, 'holds/lost.log'), 'exit=0\nhost-lock: heavy busy after 7200s\nexit=75\n');
  const r = run('check', s.config);
  assert.deepEqual(r.out.match(/^LOSTRUN .*$/gm).map((l) => l.split(' ')[2]), ['holds/lost.log']);
});

test('stale-wait spares a non-shell program whose arguments contain until', async () => {
  const marker = `/tmp/hb-marker-${process.pid}-b`;
  const s = session({ session_marker: marker, stale_wait_hours: 0 });
  const worker = spawn('python3', ['-I', '-c', 'import time; time.sleep(30)', `${marker}/until-ready.json`], { stdio: 'ignore' });
  try {
    await sleep(1200);
    assert.doesNotMatch(run('check', s.config).out, /STALEWAIT/);
    assert.ok(alive(worker.pid));
  } finally {
    worker.kill();
  }
});

test('lock_owners match exactly or by glob, not by bare prefix', () => {
  const s = session({
    units: {
      exact: { logs: ['progress/a.log'], lock_owners: ['claude/story-005'], nudge: 'x' },
      glob: { logs: ['progress/a.log'], lock_owners: ['claude/lead-*'], nudge: 'y' },
    },
  });
  write(resolve(s.dir, 'progress/a.log'), 'x\n', 120);
  writeFileSync(resolve(s.lockDir, 'heavy.holder.json'), JSON.stringify({ pid: process.pid, owner: 'claude/story-005-other-session', started_epoch: Math.floor(Date.now() / 1000) }));
  mkdirSync(resolve(s.lockDir, 'heavy.queue'));
  const ticket = resolve(s.lockDir, 'heavy.queue', '000001.1.ticket');
  writeFileSync(ticket, JSON.stringify({ pid: 1, owner: 'claude/lead-005' }));
  // Hold a flock on the ticket, as a live waiter does.
  const holder = spawn('python3', ['-I', '-c', 'import fcntl, sys, time; f = open(sys.argv[1]); fcntl.flock(f, fcntl.LOCK_EX); time.sleep(30)', ticket], { stdio: 'ignore' });
  try {
    execFileSync('/bin/sh', ['-c', 'sleep 0.5']);
    const r = run('check', s.config);
    assert.match(r.out, /^STALL exact /m);
    assert.doesNotMatch(r.out, /^STALL glob /m);
  } finally {
    holder.kill();
  }
});

test('watch with a short limit waits out the limit instead of returning at once', () => {
  const s = session({ units: { a: { logs: ['progress/a.log'], lock_owners: ['claude/a'] } } });
  write(resolve(s.dir, 'progress/a.log'), 'x\n');
  const started = Date.now();
  const r = run('watch', s.config, '--max-minutes', '0.02');
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), 'QUIET');
  assert.ok(Date.now() - started >= 1000, 'watch returned before its limit');
});

for (const [label, script] of [['exit 2', 'echo broken >&2\nexit 2'], ['exit 1 with an error', 'echo "lsof: status error" >&2\nexit 1']]) test(`a failing lsof or ps (${label}) is reported as CONFIG, not as an idle lock or a crash`, () => {
  const s = session({ units: { a: { logs: ['progress/a.log'], lock_owners: ['claude/a'] } } });
  write(resolve(s.dir, 'progress/a.log'), 'x\n', 120);
  writeFileSync(resolve(s.lockDir, 'heavy.hold.lock'), '');
  writeFileSync(resolve(s.lockDir, 'heavy.holder.json'), JSON.stringify({ pid: process.pid, owner: 'claude/a', started_epoch: Math.floor(Date.now() / 1000) }));
  const bin = resolve(s.dir, 'bin');
  mkdirSync(bin);
  for (const tool of ['lsof', 'ps']) {
    writeFileSync(resolve(bin, tool), `#!/bin/sh\n${script}\n`);
    chmodSync(resolve(bin, tool), 0o755);
  }
  const r = spawnSync('python3', ['-I', heartbeat, 'check', s.config], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^CONFIG lsof missing, failed or hung: lock checks skipped$/m);
  assert.match(r.stdout, /^CONFIG ps missing, failed or hung: process checks skipped$/m);
  assert.doesNotMatch(r.stdout, /STALL|LOSTRUN/);
});
