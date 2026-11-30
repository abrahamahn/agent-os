// src/agent/team.test.ts
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { AgentOrchestrator } from './orchestrator-o0';
import { createTask, describeTeam, formatTeam } from './team';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

async function git(cwd: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', [...args], { cwd, encoding: 'utf8' })).stdout.trim();
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-team-test-'));
  temporaryDirectories.push(root);
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await git(source, ['init', '--quiet']);
  await git(source, ['config', 'user.name', 'Agent OS Fixture']);
  await git(source, ['config', 'user.email', 'fixture@invalid.example']);
  await fs.writeFile(path.join(source, 'README.md'), 'base\n');
  await git(source, ['add', 'README.md']);
  await git(source, ['commit', '--quiet', '-m', 'base']);
  const manifestPath = path.join(root, 'capabilities.json');
  await fs.writeFile(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      activePhase: 'team',
      phases: {
        team: {
          workers: {
            pm: { capabilities: [], role: 'product-manager', runner: 'claude', webAccess: true },
            backend: { capabilities: [], role: 'backend-engineer', lifecycleRoles: ['builder'] },
            qa: { capabilities: [], role: 'qa-engineer', lifecycleRoles: ['reviewer'] },
          },
        },
      },
    }),
  );
  const orchestrator = new AgentOrchestrator({
    runtimeDir: path.join(root, 'controller'),
    allowUnsafeTestRuntime: true,
  });
  return { root, source, manifestPath, orchestrator };
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

describe('team', () => {
  it('describes each worker by role, runner, and lifecycle roles', async () => {
    const current = await fixture();
    const team = describeTeam(current.manifestPath);
    expect(team.map((member) => [member.id, member.title, member.runner])).toEqual([
      ['pm', 'Product Manager', 'claude'],
      ['backend', 'Backend Engineer', 'codex'],
      ['qa', 'QA Engineer', 'codex'],
    ]);
    expect(formatTeam(team).split('\n')[0]).toMatch(/^pm\s+Product Manager\s+claude\s+-\s+web$/u);
  });

  it('provisions an isolated workspace and registers the task in one step', async () => {
    const current = await fixture();
    await current.orchestrator.initialize('CYCLE_TEST');
    const created = await createTask(current.orchestrator, {
      id: 'catalog-1',
      title: 'Import one work per song',
      ownerAgent: 'backend',
      reviewerAgent: 'qa',
      sourceRepository: current.source,
      ownedPaths: ['src/catalog'],
      acceptanceCriteria: ['a song listed once per writer imports as one work'],
      workspaceRoot: path.join(current.root, 'workers'),
      manifestPath: current.manifestPath,
    });

    expect(created.task).toMatchObject({
      id: 'catalog-1',
      status: 'READY',
      ownerAgent: 'backend',
      reviewerAgent: 'qa',
      branch: 'agent/catalog-1',
      baseSha: await git(current.source, ['rev-parse', 'HEAD']),
      gitControlDirectory: created.gitControlDirectory,
    });
    expect(created.collectCommand).toBe(
      `git -C ${current.source} fetch ${created.gitControlDirectory} agent/catalog-1:agent/catalog-1`,
    );
    const state = await current.orchestrator.snapshot();
    expect(state.commands.map((command) => [command.kind, command.agent])).toEqual([
      ['BUILD', 'backend'],
    ]);
  });

  it('rejects unknown team members, self-review, and empty scope before provisioning', async () => {
    const current = await fixture();
    await current.orchestrator.initialize('CYCLE_TEST');
    const base = {
      id: 'bad',
      title: 'Bad task',
      sourceRepository: current.source,
      ownedPaths: ['src'],
      acceptanceCriteria: ['works'],
      workspaceRoot: path.join(current.root, 'workers'),
      manifestPath: current.manifestPath,
    };

    await expect(
      createTask(current.orchestrator, { ...base, ownerAgent: 'backnd', reviewerAgent: 'qa' }),
    ).rejects.toThrow(/owner backnd is not on the team \(pm, backend, qa\)/u);
    await expect(
      createTask(current.orchestrator, { ...base, ownerAgent: 'qa', reviewerAgent: 'qa' }),
    ).rejects.toThrow(/different team members/u);
    await expect(
      createTask(current.orchestrator, {
        ...base,
        ownerAgent: 'backend',
        reviewerAgent: 'qa',
        ownedPaths: [],
      }),
    ).rejects.toThrow(/owned path/u);
    await expect(fs.access(path.join(current.root, 'workers'))).rejects.toThrow();
  });

  it('removes the workspace when registration rejects the task, so a retry can reuse the id', async () => {
    const current = await fixture();
    await current.orchestrator.initialize('CYCLE_TEST');
    const workspaceRoot = path.join(current.root, 'workers');
    const input = {
      id: 'retry-1',
      title: 'Retry after a bad dependency',
      ownerAgent: 'backend',
      reviewerAgent: 'qa',
      sourceRepository: current.source,
      ownedPaths: ['src'],
      acceptanceCriteria: ['works'],
      workspaceRoot,
      manifestPath: current.manifestPath,
    };

    await expect(
      createTask(current.orchestrator, { ...input, dependencies: ['missing-task'] }),
    ).rejects.toThrow(/missing-task/u);
    await expect(fs.access(path.join(workspaceRoot, 'retry-1'))).rejects.toThrow();

    const created = await createTask(current.orchestrator, input);
    expect(created.task).toMatchObject({ id: 'retry-1', status: 'READY' });
  });

  it('requires an initialized cycle', async () => {
    const current = await fixture();
    await expect(
      createTask(current.orchestrator, {
        id: 'early',
        title: 'Too early',
        ownerAgent: 'backend',
        reviewerAgent: 'qa',
        sourceRepository: current.source,
        ownedPaths: ['src'],
        acceptanceCriteria: ['works'],
        manifestPath: current.manifestPath,
      }),
    ).rejects.toThrow(/agent-os init --cycle/u);
  });
});
