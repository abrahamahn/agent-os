// src/agent/command-executor.roles.test.ts
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { runCommandExecutor } from './command-executor';
import { AgentOrchestrator } from './orchestrator-o0';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', [...args], { cwd, encoding: 'utf8' });
  return result.stdout.trim();
}

async function writeExecutable(file: string, body: string): Promise<string> {
  await fs.writeFile(file, body, { mode: 0o755 });
  await fs.chmod(file, 0o755);
  return file;
}

// Records every prompt, then behaves like a cooperative Codex worker.
async function fakeCodex(root: string): Promise<string> {
  return writeExecutable(
    path.join(root, 'fake-codex'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const args = process.argv.slice(2);
const output = args[args.indexOf('--output-last-message') + 1];
const sandbox = args[args.indexOf('--sandbox') + 1];
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(path.join(root, 'prompts.jsonl'))}, JSON.stringify({ sandbox, args, prompt }) + '\\n');
  if (sandbox === 'workspace-write') {
    fs.writeFileSync('candidate.md', 'role candidate\\n');
    cp.execFileSync('git', ['add', 'candidate.md']);
    cp.execFileSync('git', ['commit', '--quiet', '-m', 'role candidate']);
    fs.writeFileSync(output, JSON.stringify({ status: 'PASS', tests: [], blockers: [] }));
  } else {
    fs.writeFileSync(output, JSON.stringify({ status: 'PASS', findings: [], evidenceInspected: ['diff'] }));
  }
});
`,
  );
}

// Mimics \`claude -p --output-format json --json-schema\`: one JSON envelope on
// stdout with the schema-validated answer in structured_output.
async function fakeClaude(root: string, mode: 'ok' | 'error' = 'ok'): Promise<string> {
  return writeExecutable(
    path.join(root, 'fake-claude'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const args = process.argv.slice(2);
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(path.join(root, 'claude.jsonl'))}, JSON.stringify({ args, prompt }) + '\\n');
  if (${JSON.stringify(mode)} === 'error') {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true }));
    return;
  }
  if (!args.includes('-p') || !args.includes('--json-schema')) process.exit(91);
  JSON.parse(args[args.indexOf('--json-schema') + 1]);
  let structured;
  if (args.includes('acceptEdits')) {
    fs.writeFileSync('candidate.md', 'claude candidate\\n');
    cp.execFileSync('git', ['add', 'candidate.md']);
    cp.execFileSync('git', ['commit', '--quiet', '-m', 'claude candidate']);
    structured = { status: 'PASS', tests: [], blockers: [] };
  } else if (args.includes('dontAsk')) {
    structured = { status: 'PASS', findings: [], evidenceInspected: ['diff'] };
  } else {
    process.exit(92);
  }
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, structured_output: structured }));
});
`,
  );
}

async function fixture(workers: Record<string, unknown>, files: Record<string, string> = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-roles-test-'));
  temporaryDirectories.push(root);
  const worktree = path.join(root, 'repo');
  const runtimeDir = path.join(root, 'controller');
  const profileDir = path.join(root, 'profile');
  await fs.mkdir(worktree);
  await fs.mkdir(profileDir);
  await git(worktree, ['init', '--quiet']);
  await git(worktree, ['config', 'user.name', 'Agent OS Fixture']);
  await git(worktree, ['config', 'user.email', 'fixture@invalid.example']);
  await fs.writeFile(path.join(worktree, 'base.md'), 'base\n');
  await git(worktree, ['add', 'base.md']);
  await git(worktree, ['commit', '--quiet', '-m', 'base']);
  const baseSha = await git(worktree, ['rev-parse', 'HEAD']);
  await git(worktree, ['switch', '-c', 'agent/roles']);

  const manifestPath = path.join(profileDir, 'capabilities.json');
  await fs.writeFile(
    manifestPath,
    JSON.stringify({ schemaVersion: 1, activePhase: 'team', phases: { team: { workers } } }),
  );
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(profileDir, name)), { recursive: true });
    await fs.writeFile(path.join(profileDir, name), body);
  }

  const orchestrator = new AgentOrchestrator({ runtimeDir, allowUnsafeTestRuntime: true });
  await orchestrator.initialize('CYCLE_TEST', baseSha);
  await orchestrator.registerTask({
    id: 'roles',
    cycle: 'CYCLE_TEST',
    title: 'Prove role-aware execution',
    priority: 1,
    ownerAgent: 'builder-1',
    reviewerAgent: 'reviewer-1',
    worktree,
    branch: 'agent/roles',
    baseSha,
    dependencies: [],
    ownedPaths: ['candidate.md'],
    acceptanceCriteria: ['candidate committed', 'independent reviewer PASS'],
  });
  return { root, runtimeDir, manifestPath, orchestrator };
}

async function jsonLines(file: string): Promise<Record<string, unknown>[]> {
  return (await fs.readFile(file, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

describe('role-aware command execution', () => {
  it('gives builder and reviewer their shared role brief plus project notes', async () => {
    const current = await fixture(
      {
        'builder-1': {
          capabilities: [],
          role: 'backend-engineer',
          charter: 'notes/backend.md',
        },
        'reviewer-1': { capabilities: [], role: 'qa-engineer', title: 'Release QA' },
      },
      { 'notes/backend.md': 'Money is integer minor units. Never floats.\n' },
    );

    const results = await runCommandExecutor({
      orchestrator: current.orchestrator,
      executable: await fakeCodex(current.root),
      capabilityManifestPath: current.manifestPath,
      runtimeDir: current.runtimeDir,
      timeoutMs: 10_000,
      maxCommands: 2,
    });

    expect(results.map((result) => [result.kind, result.verification])).toEqual([
      ['BUILD', 'ACCEPTED'],
      ['REVIEW', 'ACCEPTED'],
    ]);
    const [build, review] = await jsonLines(path.join(current.root, 'prompts.jsonl'));
    const buildPrompt = String(build?.['prompt']);
    expect(buildPrompt.startsWith('ROLE: Backend Engineer (worker builder-1)')).toBe(true);
    expect(buildPrompt).toContain('You build the server side');
    expect(buildPrompt).toContain('PROJECT NOTES\n\nMoney is integer minor units.');
    expect(buildPrompt).toContain('never widens the task');
    expect(buildPrompt).toContain('CONTROLLER TASK CONTEXT');
    expect(buildPrompt).not.toContain('RESULT AUTHORITY');
    const reviewPrompt = String(review?.['prompt']);
    expect(reviewPrompt.startsWith('ROLE: Release QA (worker reviewer-1)')).toBe(true);
    expect(reviewPrompt).toContain('default sceptic');
  });

  it('keeps workers outside the profile on Codex with no role brief', async () => {
    const current = await fixture({ someone: { capabilities: [] } });

    await runCommandExecutor({
      orchestrator: current.orchestrator,
      executable: await fakeCodex(current.root),
      capabilityManifestPath: current.manifestPath,
      runtimeDir: current.runtimeDir,
      timeoutMs: 10_000,
      maxCommands: 1,
    });

    const [build] = await jsonLines(path.join(current.root, 'prompts.jsonl'));
    expect(String(build?.['prompt'])).not.toContain('ROLE:');
  });

  it('runs Claude Code builders sandboxed and reviewers read-only, importing structured output', async () => {
    const current = await fixture({
      'builder-1': {
        capabilities: [],
        role: 'frontend-engineer',
        runner: 'claude',
        model: 'claude-sonnet-5-5',
        maxBudgetUsd: 2.5,
      },
      'reviewer-1': {
        capabilities: [],
        role: 'researcher',
        runner: 'claude',
        webAccess: true,
      },
    });

    const results = await runCommandExecutor({
      orchestrator: current.orchestrator,
      executable: path.join(current.root, 'codex-must-not-run'),
      claudeExecutable: await fakeClaude(current.root),
      capabilityManifestPath: current.manifestPath,
      runtimeDir: current.runtimeDir,
      timeoutMs: 10_000,
      maxCommands: 2,
    });

    expect(results.map((result) => [result.kind, result.verification])).toEqual([
      ['BUILD', 'ACCEPTED'],
      ['REVIEW', 'ACCEPTED'],
    ]);
    const state = await current.orchestrator.snapshot();
    expect(state.tasks[0]).toMatchObject({ status: 'READY_FOR_INTEGRATION' });

    const [build, review] = await jsonLines(path.join(current.root, 'claude.jsonl'));
    const buildArgs = build?.['args'] as string[];
    expect(buildArgs).toEqual(
      expect.arrayContaining(['-p', '--no-session-persistence', 'acceptEdits']),
    );
    expect(buildArgs[buildArgs.indexOf('--permission-prompts') + 1]).toBe('none');
    expect(buildArgs[buildArgs.indexOf('--model') + 1]).toBe('claude-sonnet-5-5');
    expect(buildArgs[buildArgs.indexOf('--max-budget-usd') + 1]).toBe('2.5');
    expect(buildArgs).not.toContain('WebSearch');
    const buildSettings = JSON.parse(buildArgs[buildArgs.indexOf('--settings') + 1] ?? '{}') as {
      sandbox: Record<string, unknown>;
    };
    expect(buildSettings.sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
    });
    expect(String(build?.['prompt']).startsWith('ROLE: Frontend Engineer')).toBe(true);

    const reviewArgs = review?.['args'] as string[];
    expect(reviewArgs).toEqual(
      expect.arrayContaining(['dontAsk', 'Read', 'WebSearch', 'WebFetch']),
    );
    expect(reviewArgs).not.toContain('acceptEdits');
    const disallowed = reviewArgs.slice(reviewArgs.indexOf('--disallowedTools') + 1);
    expect(disallowed.slice(0, 3)).toEqual(['Edit', 'Write', 'NotebookEdit']);
    const reviewSettings = JSON.parse(reviewArgs[reviewArgs.indexOf('--settings') + 1] ?? '{}') as {
      sandbox: Record<string, unknown>;
    };
    expect(reviewSettings.sandbox['autoAllowBashIfSandboxed']).toBe(false);

    const runs = path.join(current.runtimeDir, 'command-runs');
    const [firstRun] = await fs.readdir(runs);
    expect(
      JSON.parse(await fs.readFile(path.join(runs, firstRun ?? '', 'final.json'), 'utf8')),
    ).toMatchObject({ status: 'PASS' });
  });

  it('refuses to import a Claude Code error result', async () => {
    const current = await fixture({
      'builder-1': { capabilities: [], role: 'backend-engineer', runner: 'claude' },
      'reviewer-1': { capabilities: [], role: 'qa-engineer' },
    });

    await expect(
      runCommandExecutor({
        orchestrator: current.orchestrator,
        claudeExecutable: await fakeClaude(current.root, 'error'),
        capabilityManifestPath: current.manifestPath,
        runtimeDir: current.runtimeDir,
        timeoutMs: 10_000,
        maxCommands: 1,
      }),
    ).rejects.toThrow(/Claude Code command .* without a parseable structured result/u);

    const state = await current.orchestrator.snapshot();
    expect(state.artifacts).toHaveLength(0);
  });

  it('releases the command untouched when a role charter cannot be read', async () => {
    const current = await fixture({
      'builder-1': { capabilities: [], role: 'backend-engineer', charter: 'notes/missing.md' },
      'reviewer-1': { capabilities: [] },
    });

    await expect(
      runCommandExecutor({
        orchestrator: current.orchestrator,
        executable: await fakeCodex(current.root),
        capabilityManifestPath: current.manifestPath,
        runtimeDir: current.runtimeDir,
        timeoutMs: 10_000,
        maxCommands: 1,
      }),
    ).rejects.toThrow(/role could not be resolved/u);

    const state = await current.orchestrator.snapshot();
    expect(state.commands.find((command) => command.kind === 'BUILD')).toMatchObject({
      status: 'PENDING',
    });
    await expect(fs.access(path.join(current.root, 'prompts.jsonl'))).rejects.toThrow();
  });
});
