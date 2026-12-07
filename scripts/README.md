# Skill Packaging and Evaluation

This directory contains packaging and evaluation tools for shared skills used by Codex, Claude Code, OMP and Antigravity.

## Overview

This directory contains two main tools:

1. **`package-skills.go`** - Packages skills into a zip file for uploading to Claude web (claude.ai)
2. **`codex-sync.go`** - Copies complete portable skill bundles to a selected discovery directory; it does not translate their instructions

**IMPORTANT:** Run these scripts from the repository root directory, not from within the `scripts/` directory.

---

## Check Plugin Metadata

Run `pnpm check:plugins` before publishing plugin metadata changes. This checks
the Codex, Claude Code, OMP and Antigravity catalogues and discovery manifests
against `src/`, including plugin names, source paths, skill inventories,
repository URLs, manifest versions, Antigravity manifest schema fields and MCP
configuration parity between `.mcp.json` and `mcp_config.json`.

Keep the OMP catalogue and per-plugin manifests identical to the Claude Code
copies. Keep each catalogue entry's `version` aligned with all four host
manifests. OMP uses the entry version to detect available upgrades. The check
rejects differences between the OMP and Claude Code metadata.

This check does not call a model, install plugins or start MCP servers.
Also validate and install through each target harness (for Antigravity, run
`agy plugin validate ./src/<plugin>`). See the
[installation instructions](../README.md#install-with-codex).

---

## Evaluate Skills

Skill evaluations use [Promptfoo](https://www.promptfoo.dev/). Each suite compares
the current skill with a no-skill baseline over realistic behavioural scenarios.

```bash
# Install the pinned evaluator
pnpm install --frozen-lockfile

# Validate configuration without model calls
pnpm eval:skills:check

# Run every skill regression as a test
pnpm test:skills

# Compare every baseline and skill side by side
pnpm eval:skills

# Run the trigger-selection suites for the skills that have one
pnpm test:skills:triggers

# Filter any command to one skill
pnpm eval:skills:check -- commit-messages
pnpm test:skills -- commit-messages
pnpm eval:skills -- commit-messages
pnpm test:skills:triggers -- debug

# Open the local results UI
pnpm eval:skills:view
```

Treatment prompts read the current skill `SKILL.md`, so edits need no fixture
update. An isolated Codex judge scores each response against the case rubric.
New portable suites select `codex_path_override: codex` so the installed CLI supports the chosen model; keep `codex` on PATH. Their subject and judge use Astra Medium. The SDK-bundled binary may be older. Provider errors are infrastructure failures, never behavioural RED.

The runner sets `HOME` for Promptfoo to `<tmpdir>/skill-evals-home`, which holds only a `.codex` link to your Codex home (`$CODEX_HOME` or `~/.codex`). This keeps user skills in `~/.agents/skills` out of every run, and Codex sign-in still works. If you call `promptfoo` directly, user skills are visible again.

The `test:skills` command runs only treatments with a 1.0 gate; the full comparisons
report baseline and treatment side by side and are informational.

Concurrent Promptfoo processes must not share a SQLite result store. Set a
different `PROMPTFOO_CONFIG_DIR` for each invocation. Create a new owned directory:

```sh
run_dir=$(mktemp -d "${TMPDIR:-/tmp}/skill-eval.XXXXXX")
PROMPTFOO_CONFIG_DIR="$run_dir/creator" pnpm test:skills -- create-verification-skill
```

Keep each store until its results and earlier failed attempts have been recorded.
`SQLITE_BUSY` is an infrastructure failure, not a behavioural result.

Promptfoo and its reports run locally, but this configuration sends the skill and
scenario text to the model behind the existing Codex login. Change the provider to
a local agent/model when inference must stay on the machine.

### Trigger selection

The main suite tests behaviour after activation. A skill whose description
changed also needs a trigger-selection suite, which tests whether the skill
fires at all. Put it in `evals/<skill>/trigger.promptfooconfig.yaml` and give it
one relative provider `working_dir` below the eval directory, separate from the baseline workspace.
Use a separate clean `grading-workspace` for rubric providers. Do not grade
from the populated subject fixture or a reused baseline workspace.

`pnpm test:skills:triggers` copies the complete current skill directory into
`<working_dir>/.agents/skills/<skill>/` before each run, then evaluates the
trigger config. That `.agents/skills/` directory is owned disposable test data.
By default it holds exactly one current skill, including all relative resources.
For handoff-selection cases, declare `metadata.fixture_skills` as an array of
companion names. The runner resolves each canonical source uniquely and refreshes
its complete bundle on every run, including on a clean checkout.

Set `metadata.keep_skills` to an array of names to preserve fixture-specific
siblings instead. Keep it at the top level alongside `metadata.fixture_skills`,
not inside provider configuration. A skill cannot be both refreshed and kept.
The runner rejects misplaced `provider.config.keep_skills` before fixture
cleanup, so forgotten migrations cannot delete kept fixtures. It passes the
original YAML to Promptfoo unchanged, preserving relative paths and aliases.
Other unknown provider options still fail native validation.

`check` also validates trigger fixture metadata, canonical companion sources
and owned paths. It does not create, refresh or prune the fixture. Invalid
metadata fails before native validation of that trigger config; other configs
still receive their own validation.

All names and sources are checked before cleanup. Paths outside the suite,
symlink ancestors, kept symlinks and duplicate source names are rejected. Do not
put user skills in this owned fixture unless `metadata.keep_skills` names them. Generated
copies are git-ignored: a committed copy would drift from the source. Edit the
canonical skill, not the fixture.

Trigger runs report rather than gate. Activation is nondeterministic, and
Promptfoo's `skill-used` heuristic counts any read of `SKILL.md` as use, so an
exclusion the agent applies after reading the skill still counts as activation.
Judge such cases with `agent-rubric` on the response instead. A symlink does not
work as the fixture, because Codex resolves it to the source path.

Run `node --test scripts/run-skill-evals.test.mjs` to check fixture ownership,
copying and cleanup without model calls. The deterministic integration cases
also run the installed Promptfoo CLI, resolved through its package `bin` entry,
with a local custom provider and a separate result store per invocation. They
check relative prompts, native provider validation, real trigger results and
failed assertions: trigger mode reports them, while test mode gates on them.

Use `skill-doctor` separately to find trigger problems in real conversation history.

---

## Package Skills for Claude Web

The `package-skills.go` script creates individual zip files for each skill from the marketplace, ready to upload to the Claude web interface at claude.ai.

### Why Use This?

Upload the packaged skills to Claude web to access all plugin skills directly in your browser sessions without needing Claude Code CLI. Each skill is packaged as a separate zip file that can be uploaded independently.

### Quick Start

Run these commands from the repository root:

```bash
# Create individual zip files in .dist directory (default)
go run scripts/package-skills.go

# Create zip files in a custom directory
go run scripts/package-skills.go --output ~/my-skills

# Validate skills without creating zip files (dry run)
go run scripts/package-skills.go --dry-run --verbose
```

### Usage

```bash
go run scripts/package-skills.go [flags]
```

### Flags

| Flag                   | Description                                      | Default                             |
| ---------------------- | ------------------------------------------------ | ----------------------------------- |
| `--output <dir>`       | Output directory for skill zip files             | `.dist`                             |
| `--marketplace <file>` | Path to marketplace.json                         | `./.claude-plugin/marketplace.json` |
| `--prefix`             | Prefix skill names with plugin name              | `false`                             |
| `--verbose`            | Enable verbose logging                           | `false`                             |
| `--dry-run`            | Validate without creating zip files              | `false`                             |

### Examples

#### Create zip files in default .dist directory

```bash
go run scripts/package-skills.go
# Creates: .dist/commit-messages.zip, .dist/react.zip, etc.
```

#### Create zip files in custom directory

```bash
go run scripts/package-skills.go --output ~/Downloads/claude-skills
```

#### Prefix skill names with plugin name

```bash
go run scripts/package-skills.go --prefix
# Creates: .dist/core-commit-messages.zip, .dist/web-react.zip, .dist/app-swift-testing.zip, etc.
```

#### Verbose dry run

```bash
go run scripts/package-skills.go --dry-run --verbose
```

### How It Works

1. **Reads marketplace.json** - Discovers all plugins and their skills
2. **Validates skills** - Ensures each skill has required SKILL.md file
3. **Creates individual zips** - Each skill packaged in its own zip file with optional plugin prefix
4. **Packages files** - Recursively adds all skill files to each zip. Skills listed under Derived skills in `THIRD_PARTY_NOTICES.md` also receive that file, so the upstream MIT notice travels with the bundle
5. **Reports statistics** - Shows skills packaged, files added, and zip files created

### Using Packaged Skills

1. Run the script to create individual zip files in the `.dist` directory
2. Visit claude.ai
3. Upload each zip file individually in the skills section
4. Access the skills in your web conversations

---

## Sync Skills to Codex CLI

The `codex-sync.go` script converts and copies skills from the Claude plugin marketplace to the Codex skills format, making them available for use in OpenAI's Codex CLI.

## Quick Start

Run these commands from the repository root:

```bash
# Sync all skills to ~/.codex/skills (user-level)
go run scripts/codex-sync.go

# Sync to .codex/skills in current project (project-level)
go run scripts/codex-sync.go --project

# Dry run to see what would be synced
go run scripts/codex-sync.go --dry-run --verbose
```

## Installation

### Build the binary

From the repository root:

```bash
go build -o codex-sync scripts/codex-sync.go
```

### Run directly with go run

From the repository root:

```bash
go run scripts/codex-sync.go [flags]
```

## Usage

```bash
codex-sync [flags]
```

### Flags

| Flag                   | Description                                       | Default                             |
| ---------------------- | ------------------------------------------------- | ----------------------------------- |
| `--output <dir>`       | Custom output directory for Codex skills          | `~/.codex/skills`                   |
| `--plugins <dir>`      | Directory containing Claude plugins               | `./src`                             |
| `--marketplace <file>` | Path to marketplace.json                          | `./.claude-plugin/marketplace.json` |
| `--project`            | Install to `.codex/skills` in current directory   | `false`                             |
| `--prefix`             | Prefix skill names with plugin name               | `false`                             |
| `--verbose`            | Enable verbose logging                            | `false`                             |
| `--dry-run`            | Show what would be synced without modifying files | `false`                             |

## Examples

### User-level installation (default)

Installs skills to `~/.codex/skills` for all your Codex sessions. Run from repository root:

```bash
go run scripts/codex-sync.go
```

### Project-level installation

Installs skills to `.codex/skills` in the current repository. Run from repository root:

```bash
go run scripts/codex-sync.go --project
```

### Custom output directory

Run from repository root:

```bash
go run scripts/codex-sync.go --output /path/to/custom/skills
```

### Verbose dry run

See exactly what would be synced without making changes. Run from repository root:

```bash
go run scripts/codex-sync.go --dry-run --verbose
```

### Sync specific marketplace file

Run from repository root:

```bash
go run scripts/codex-sync.go --marketplace /path/to/marketplace.json
```

## How It Works

1. **Reads marketplace.json** - Discovers all plugins and their skills
2. **Finds skill directories** - Locates each skill's SKILL.md and supporting files
3. **Creates flat structure** - Skills use their original names (e.g., `commit-messages`, `react`) or prefixed names with `--prefix` flag
4. **Copies files** - Recursively copies all skill files to the target directory. Skills listed under Derived skills in `THIRD_PARTY_NOTICES.md` also receive that file
5. **Maintains structure** - Preserves directory structure within each skill folder

**Note:** Changes to source skills require re-running the sync to update the copied files in Codex.

## Skill Naming Convention

By default, skills are synced with their original names (flattened structure without plugin prefix):

| Claude Plugin Skill    | Codex Skill Name (default) | With `--prefix` flag   |
| ---------------------- | -------------------------- | ---------------------- |
| `core:commit-messages` | `commit-messages`          | `core-commit-messages` |
| `web:react`            | `react`                    | `web-react`            |
| `app:swift-testing`    | `swift-testing`            | `app-swift-testing`    |

**Note:** All skill names are unique across plugins, so no conflicts occur with the flattened structure.

## Using Synced Skills in Codex

After syncing, you can use skills in Codex CLI:

```bash
# Invoke a skill explicitly (using default flattened names)
$commit-messages
$react
$swift-testing

# Or with --prefix flag enabled
$core-commit-messages
$web-react
$app-swift-testing

# Let Codex auto-select based on context
# Just describe what you need and Codex will use the appropriate skill
```

## Supported Skill Features

The sync tool preserves all skill features:

- ✅ SKILL.md with YAML frontmatter
- ✅ Reference documentation files
- ✅ Scripts and executables
- ✅ Resource files and assets
- ✅ Nested directory structures

## Skill inventory

Both scripts read `.claude-plugin/marketplace.json`; [the repository README](../README.md) describes the inventory. The `core:principles` skill groups all 54 engineering principles as progressive-disclosure reference files under `references/`. The copier and zip packager preserve reference files. They also copy [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) into each bundle whose name is listed in that file, so every declared pstack adaptation keeps the upstream MIT notice. Other skills are copied as they are. The repository root `LICENSE` stays at the root.

The same flat bundles can be used by other compatible loaders, including OMP. Install into a directory the target harness actually discovers and verify activation there. Do not install competing copies of the same skill name.

## Troubleshooting

### Common Issues (Both Scripts)

#### "SKILL.md not found" error

Ensure the skill directory exists and contains a SKILL.md file:

```bash
ls -la src/core/skills/commit-messages/
```

#### Skills have no content or missing files

Verify the marketplace.json correctly references skill paths:

```bash
cat .claude-plugin/marketplace.json | grep -A 5 "skills"
```

### Package Skills Issues

#### "Permission denied" when creating zip files

Ensure you have write permissions to the output directory:

```bash
# Check current directory permissions
ls -la .

# Or specify a directory where you have write access
go run scripts/package-skills.go --output ~/Downloads/claude-skills
```

#### Zip files are empty or incomplete

Run with verbose flag to see what's being packaged:

```bash
go run scripts/package-skills.go --dry-run --verbose
```

#### Output directory not created

The script automatically creates the output directory if it doesn't exist. If you see errors, ensure the parent directory exists and you have write permissions.

### Codex Sync Issues

#### "Permission denied" when creating directories

Ensure you have write permissions to the target directory:

```bash
# For user-level install
chmod 755 ~/.codex

# For project-level install
chmod 755 .codex
```

#### Skills not appearing in Codex

1. Verify the sync completed successfully
2. Check the output directory contains the skills:
   ```bash
   ls -la ~/.codex/skills/
   ```
3. Restart your Codex CLI session

## Development

### Project Structure

```
scripts/
├── package-skills.go   # Package skills to zip for Claude web
├── codex-sync.go       # Sync skills to Codex CLI
├── go.mod              # Go module definition
└── README.md           # This file
```

### Code Structure

Both scripts share similar architecture:

**package-skills.go:**
- `main()` - CLI argument parsing and orchestration
- `readMarketplace()` - Parses marketplace.json
- `createSkillsZip()` - Creates and manages zip archive
- `packagePlugin()` - Packages all skills for a plugin
- `packageSkill()` - Adds individual skill to zip
- `addFileToZip()` - Adds files to zip with compression

**codex-sync.go:**
- `main()` - CLI argument parsing and orchestration
- `readMarketplace()` - Parses marketplace.json
- `syncPlugin()` - Syncs all skills for a plugin
- `syncSkill()` - Syncs individual skill directory
- `copyFile()` - Copies files with permissions

### Testing

Run dry runs to test without modifying files. From repository root:

```bash
# Test package-skills.go (zip packaging)
go run scripts/package-skills.go --dry-run --verbose

# Test codex-sync.go (Codex sync)
go run scripts/codex-sync.go --dry-run --verbose
```

## References

### Claude Web
- [Claude Web Interface](https://claude.ai)
- [Agent Skills Open Standard](https://agentskills.io)

### OpenAI Codex
- [OpenAI Codex Skills Documentation](https://developers.openai.com/codex/skills/)
- [OpenAI Skills Catalog](https://github.com/openai/skills)

## License

These scripts are part of this repository and follow the same license.
