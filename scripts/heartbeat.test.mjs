import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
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

test('heals an orphaned sleep that holds the lock after its holder died', async () => {
  const s = session({ units: { story: { logs: ['progress/*.log'], lock_owners: ['claude/story'] } } });
  write(resolve(s.dir, 'progress/story.log'), 'x\n');
  const env = { ...process.env, AGENT_LOCK_DIR: s.lockDir };
  // The incident: a watchdog sleep inherits the lock descriptor and outlives the hold.
  const orphan = leave(s, env, 'claude/story', ['sleep', '60']);
  assert.ok(alive(orphan));
  assert.match(execFileSync('bash', [hostLock, 'status', 'heavy'], { env, encoding: 'utf8' }), /ORPHANED/);

  const r = run('check', s.config);
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(`^HEALED orphan-lock killed ${orphan} 'sleep 60' that held heavy after holder \\d+ \\(claude/story\\) died$`, 'm'));
  await sleep(300);
  assert.ok(!alive(orphan));
  assert.doesNotMatch(execFileSync('bash', [hostLock, 'status', 'heavy'], { env, encoding: 'utf8' }), /HELD|ORPHANED/);
  assert.match(readFileSync(resolve(s.dir, 'heal.log'), 'utf8'), /HEALED orphan-lock/);
});

for (const [name, owner, argv, shown] of [
  ['a non-sleep process of this session', 'claude/story', ['perl', '-e', 'sleep 60'], 'perl -e sleep 60'],
  ["another session's idle sleep", 'codex/other', ['sleep', '61'], 'sleep 61'],
]) {
  test(`reports, but does not kill, ${name} that outlives its holder`, () => {
    const s = session({ units: { story: { logs: ['progress/*.log'], lock_owners: ['claude/story'] } } });
    write(resolve(s.dir, 'progress/story.log'), 'x\n');
    const child = leave(s, { ...process.env, AGENT_LOCK_DIR: s.lockDir }, owner, argv);
    try {
      const r = run('check', s.config);
      assert.match(r.out, new RegExp(`^ORPHANLOCK holder \\d+ \\(${owner}\\) is dead, 0 min; pid ${child} '${shown}' still holds the lock file$`, 'm'));
      assert.ok(alive(child));
    } finally {
      process.kill(child);
    }
  });
}

test('stops only stale until-loops that carry the session marker', async () => {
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
    assert.match(r.out, new RegExp(`^HEALED stale-wait killed ${mine.pid} `, 'm'));
    await sleep(300);
    assert.ok(!alive(mine.pid));
    for (const p of [other, monitor, self]) assert.ok(alive(p.pid), `pid ${p.pid} must survive`);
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
