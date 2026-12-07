import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repository = 'https://github.com/mintuz/skills';
const antigravitySchema = 'https://antigravity.google/schemas/v1/plugin.json';
const antigravityAllowedKeys = new Set([
  '$schema',
  'name',
  'displayName',
  'display_name',
  'description',
  'version',
  'disabled',
  'logo',
  'suggestedPrompts',
  'suggested_prompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
]);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const directories = (path) => readdirSync(path, { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
const names = (entries) => entries.map((entry) => entry.name).sort();
const inside = (base, path, { requireDotSlash = true } = {}) => {
  assert.equal(typeof path, 'string', 'Component and source paths must be strings');
  if (requireDotSlash) {
    assert.ok(path.startsWith('./'), `Expected a relative path: ${path}`);
  }
  const target = resolve(base, path);
  const remainder = relative(base, target);
  assert.ok(remainder !== '..' && !remainder.startsWith('../') && !isAbsolute(remainder),
    `Path escapes its root: ${path}`);
  assert.ok(existsSync(target), `Missing path: ${target}`);
  return target;
};

const shared = readJson(resolve(root, '.claude-plugin/marketplace.json'));
const codex = readJson(resolve(root, '.agents/plugins/marketplace.json'));
const omp = readJson(resolve(root, '.omp-plugin/marketplace.json'));
const antigravityDiscovery = readJson(resolve(root, '.agents/plugins.json'));
assert.deepEqual(omp, shared, 'OMP and Claude Code catalogues differ');
const pluginNames = directories(resolve(root, 'src'));
assert.equal(shared.name, codex.name, 'Marketplace names differ');
assert.ok(shared.owner?.name, 'Claude Code and OMP require owner.name');
assert.deepEqual(names(shared.plugins), pluginNames, 'Shared catalogue does not match src/');
assert.deepEqual(names(codex.plugins), pluginNames, 'Codex catalogue does not match src/');
assert.ok(Array.isArray(antigravityDiscovery.entries) && antigravityDiscovery.entries.length > 0,
  'Antigravity .agents/plugins.json must declare at least one entry');
const antigravityRoots = antigravityDiscovery.entries.map((entry) =>
  inside(root, entry.path, { requireDotSlash: false }));
assert.ok(antigravityRoots.includes(resolve(root, 'src')),
  'Antigravity .agents/plugins.json must include src');

let skillCount = 0;
for (const entry of shared.plugins) {
  const pluginRoot = inside(root, entry.source);
  assert.equal(pluginRoot, resolve(root, 'src', entry.name), `Wrong source for ${entry.name}`);
  const claude = readJson(resolve(pluginRoot, '.claude-plugin/plugin.json'));
  const ompManifest = readJson(resolve(pluginRoot, '.omp-plugin/plugin.json'));
  assert.deepEqual(ompManifest, claude, `OMP and Claude Code manifests differ for ${entry.name}`);
  const manifest = readJson(resolve(pluginRoot, '.codex-plugin/plugin.json'));
  const antigravity = readJson(resolve(pluginRoot, '.antigravity-plugin/plugin.json'));
  const codexEntry = codex.plugins.find((plugin) => plugin.name === entry.name);
  assert.equal(codexEntry.source.source, 'local', `Expected a local source for ${entry.name}`);
  assert.equal(inside(root, codexEntry.source.path), pluginRoot, `Sources differ for ${entry.name}`);
  for (const key of Object.keys(antigravity)) {
    assert.ok(antigravityAllowedKeys.has(key),
      `Unsupported Antigravity manifest key "${key}" for ${entry.name}`);
  }
  assert.equal(antigravity.$schema, antigravitySchema,
    `Unexpected Antigravity $schema for ${entry.name}`);
  assert.match(antigravity.name, /^[a-z0-9]+(-[a-z0-9]+)*$/,
    `Antigravity name must be kebab-case for ${entry.name}`);
  assert.ok(typeof antigravity.displayName === 'string' && antigravity.displayName.trim().length > 0,
    `Missing Antigravity displayName for ${entry.name}`);
  assert.ok(typeof antigravity.description === 'string' && antigravity.description.trim().length > 0,
    `Missing Antigravity description for ${entry.name}`);
  if (antigravity.suggestedPrompts !== undefined) {
    assert.ok(Array.isArray(antigravity.suggestedPrompts) &&
      antigravity.suggestedPrompts.length > 0 &&
      antigravity.suggestedPrompts.length <= 3,
      `Antigravity suggestedPrompts must have 1 to 3 entries for ${entry.name}`);
  }
  for (const metadata of [claude, manifest, antigravity]) {
    assert.equal(metadata.name, entry.name, `Manifest name differs for ${entry.name}`);
    assert.match(metadata.version, /^\d+\.\d+\.\d+$/, `Invalid version for ${entry.name}`);
    assert.equal(metadata.repository, repository, `Stale repository for ${entry.name}`);
  }
  assert.equal(claude.version, manifest.version, `Host versions differ for ${entry.name}`);
  assert.equal(claude.version, antigravity.version, `Antigravity version differs for ${entry.name}`);
  assert.equal(entry.version, claude.version, `Catalogue version differs for ${entry.name}`);
  const skillsRoot = inside(pluginRoot, manifest.skills);
  const skillNames = directories(skillsRoot);
  const registeredSkills = entry.skills.map((path) => {
    const skillRoot = inside(pluginRoot, path);
    assert.ok(existsSync(resolve(skillRoot, 'SKILL.md')), `Missing SKILL.md: ${path}`);
    return relative(skillsRoot, skillRoot);
  }).sort();
  assert.deepEqual(registeredSkills, skillNames, `Skill inventory differs for ${entry.name}`);
  for (const skill of skillNames) {
    assert.ok(existsSync(resolve(skillsRoot, skill, 'SKILL.md')), `Missing SKILL.md: ${skill}`);
  }
  const mcpPath = resolve(pluginRoot, '.mcp.json');
  const antigravityMcpPath = resolve(pluginRoot, 'mcp_config.json');
  if (existsSync(mcpPath)) {
    assert.equal(inside(pluginRoot, manifest.mcpServers), mcpPath,
      `MCP configuration differs for ${entry.name}`);
    const mcpServers = readJson(mcpPath).mcpServers;
    assert.ok(mcpServers, `Invalid MCP configuration for ${entry.name}`);
    assert.ok(existsSync(antigravityMcpPath), `Missing Antigravity mcp_config.json for ${entry.name}`);
    const antigravityMcpServers = readJson(antigravityMcpPath).mcpServers;
    assert.ok(antigravityMcpServers, `Invalid Antigravity mcp_config.json for ${entry.name}`);
    assert.deepEqual(Object.keys(antigravityMcpServers).sort(), Object.keys(mcpServers).sort(),
      `Antigravity MCP server names differ for ${entry.name}`);
    for (const [serverName, serverConfig] of Object.entries(mcpServers)) {
      const agyServer = antigravityMcpServers[serverName];
      assert.equal(agyServer.command, serverConfig.command,
        `Antigravity MCP command differs for ${entry.name}:${serverName}`);
      assert.deepEqual(agyServer.args, serverConfig.args,
        `Antigravity MCP args differ for ${entry.name}:${serverName}`);
      assert.equal(agyServer.timeout, undefined,
        `Use timeoutSeconds instead of timeout in Antigravity mcp_config.json for ${entry.name}:${serverName}`);
    }
  } else {
    assert.equal(manifest.mcpServers, undefined, `Unexpected MCP configuration for ${entry.name}`);
    assert.ok(!existsSync(antigravityMcpPath),
      `Unexpected Antigravity mcp_config.json for ${entry.name}`);
  }
  skillCount += skillNames.length;
}

const walkFiles = (dir) => {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
};

// 1. Static link validator for core principles references across all plugins under src/
const allSrcMdFiles = walkFiles(resolve(root, 'src')).filter((file) => file.endsWith('.md'));
const brokenLinks = [];
const principleLinkPattern = /(?:\.\.\/)*principles\/references\/([a-z0-9-]+\.md)/g;
for (const file of allSrcMdFiles) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    for (const match of line.matchAll(principleLinkPattern)) {
      const target = resolve(dirname(file), match[0]);
      if (!existsSync(target)) {
        brokenLinks.push(`${relative(root, file)}:${index + 1} -> ${match[0]}`);
      }
    }
  });
}
assert.deepEqual(brokenLinks, [],
  `Broken principle reference link(s):\n${brokenLinks.join('\n')}`);

// Validate router links in src/core/skills/principles/SKILL.md and exact parity with references/*.md
const principlesSkillPath = resolve(root, 'src/core/skills/principles/SKILL.md');
const principlesSkillLines = readFileSync(principlesSkillPath, 'utf8').split('\n');
const brokenRouterLinks = [];
const routerTargets = new Set();
principlesSkillLines.forEach((line, index) => {
  for (const match of line.matchAll(/\]\((references\/([a-z0-9-]+\.md))\)/g)) {
    routerTargets.add(match[2]);
    const target = resolve(dirname(principlesSkillPath), match[1]);
    if (!existsSync(target)) {
      brokenRouterLinks.push(`${relative(root, principlesSkillPath)}:${index + 1} -> ${match[1]}`);
    }
  }
});
assert.deepEqual(brokenRouterLinks, [],
  `Broken router reference link(s):\n${brokenRouterLinks.join('\n')}`);

const principleRefDir = resolve(root, 'src/core/skills/principles/references');
const principleRefFiles = walkFiles(principleRefDir).filter((file) => file.endsWith('.md'));
const actualRefNames = principleRefFiles.map((file) => relative(principleRefDir, file)).sort();
assert.deepEqual([...routerTargets].sort(), actualRefNames,
  'Mismatch between router links in src/core/skills/principles/SKILL.md and files in references/');

const brokenSiblingLinks = [];
for (const file of principleRefFiles) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/\]\(([a-z0-9-]+\.md)\)/g)) {
      const target = resolve(dirname(file), match[1]);
      if (!existsSync(target)) {
        brokenSiblingLinks.push(`${relative(root, file)}:${index + 1} -> ${match[1]}`);
      }
    }
  });
}
assert.deepEqual(brokenSiblingLinks, [],
  `Broken principle sibling reference link(s):\n${brokenSiblingLinks.join('\n')}`);

// Reject any leftover standalone principle-* references under src/
const legacyPrincipleRefs = [];
for (const file of allSrcMdFiles) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/\bprinciple-[a-z0-9-]+\b/g)) {
      legacyPrincipleRefs.push(`${relative(root, file)}:${index + 1} -> ${match[0]}`);
    }
  });
}
assert.deepEqual(legacyPrincipleRefs, [],
  `Legacy standalone principle-* reference(s) found under src/:\n${legacyPrincipleRefs.join('\n')}`);

// 2. Public-boundary deny-list across all files under src/
const denyList = [
  { label: 'secret-sauce', pattern: /\bsecret-sauce\b/i },
  { label: 'work-queue', pattern: /\bwork-queue\b/i },
  { label: 'task-intake', pattern: /\btask-intake\b/i },
  { label: 'pr-queue', pattern: /\bpr-queue\b/i },
  { label: 'factory:', pattern: /\bfactory:/i },
  { label: 'Agent Runs', pattern: /\bAgent Runs\b/i },
  { label: 'Agent Queue', pattern: /\bAgent Queue\b/i },
  { label: 'Operating Manual', pattern: /\bOperating Manual\b/i },
  { label: 'Notion workflow', pattern: /\bNotion\s+(?:Tasks|Agent Queue|Agent Runs|Operating Manual|review queue)\b/i },
  { label: 'Astra', pattern: /\bAstra\b/i },
  { label: 'Fable', pattern: /\bFable\b/i },
  { label: 'mintuz/lowdown', pattern: /mintuz\/lowdown/i },
  { label: 'mintuz/wakewise', pattern: /mintuz\/wakewise/i },
];
const boundaryViolations = [];
for (const file of walkFiles(resolve(root, 'src'))) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    for (const rule of denyList) {
      if (rule.pattern.test(line)) {
        boundaryViolations.push(`${relative(root, file)}:${index + 1} matched "${rule.label}"`);
      }
    }
  });
}
assert.deepEqual(boundaryViolations, [],
  `Public-boundary deny-list violation(s):\n${boundaryViolations.join('\n')}`);

console.log(`Validated ${pluginNames.length} plugins and ${skillCount} skills for Codex, Claude Code, OMP and Antigravity.`);
