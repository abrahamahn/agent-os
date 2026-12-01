// src/agent/team.ts
//
// Team view and one-step task creation on top of the existing controller. A
// team is the active phase of the capability profile: each worker has a shared
// role (roles/<id>.md), optional project notes, and a runner.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  capabilityManifestPath,
  loadCapabilityManifest,
  loadWorkerRole,
} from '../control-plane/capability-manifest';

import { provisionWorkerWorkspace } from './worker-workspace';

import type { WorkerRunner } from '../control-plane/capability-manifest';
import type { AgentOrchestrator } from './orchestrator-o0';
import type { TaskRecord } from './orchestrator-types';

const execFileAsync = promisify(execFile);

export interface TeamMember {
  readonly id: string;
  readonly title: string;
  readonly role?: string;
  readonly runner: WorkerRunner;
  readonly model?: string;
  readonly lifecycleRoles: readonly string[];
  readonly webAccess: boolean;
  readonly hasCharter: boolean;
}

/** Lists the active phase's workers. Fails if any role or charter cannot be read. */
export function describeTeam(manifestPath = capabilityManifestPath()): TeamMember[] {
  const manifest = loadCapabilityManifest(manifestPath);
  const workers = manifest.phases[manifest.activePhase]?.workers ?? {};
  return Object.entries(workers).map(([id, policy]) => {
    const role = loadWorkerRole(id, manifestPath);
    return {
      id,
      title: role.title ?? id,
      ...(role.role === undefined ? {} : { role: role.role }),
      runner: role.runner,
      ...(role.model === undefined ? {} : { model: role.model }),
      lifecycleRoles: policy.lifecycleRoles ?? [],
      webAccess: role.webAccess,
      hasCharter: role.charter !== undefined,
    };
  });
}

export function formatTeam(members: readonly TeamMember[]): string {
  if (members.length === 0) return 'No workers in the active phase.';
  const rows = members.map((member) => [
    member.id,
    member.title,
    member.runner + (member.model === undefined ? '' : ` (${member.model})`),
    member.lifecycleRoles.join(', ') || '-',
    member.webAccess ? 'web' : '',
  ]);
  const widths = [0, 1, 2, 3].map((column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) => (column < 4 ? cell.padEnd(widths[column] ?? 0) : cell))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

export interface NewTaskInput {
  readonly id: string;
  readonly title: string;
  readonly ownerAgent: string;
  readonly reviewerAgent: string;
  readonly sourceRepository: string;
  readonly baseSha?: string;
  readonly ownedPaths: readonly string[];
  readonly acceptanceCriteria: readonly string[];
  readonly dependencies?: readonly string[];
  readonly priority?: number;
  readonly workspaceRoot?: string;
  readonly manifestPath?: string;
}

export interface NewTaskResult {
  readonly task: TaskRecord;
  readonly worktree: string;
  readonly gitControlDirectory: string;
  readonly branch: string;
  /** Command that copies the finished branch back into the source repository. */
  readonly collectCommand: string;
}

function shellQuote(value: string): string {
  return /^[\w./:@=-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Provisions an isolated worker workspace from the source repository and
 * registers the task. Builder and reviewer must be distinct members of the
 * active team so a typo cannot create an unconfigured agent.
 */
export async function createTask(
  orchestrator: AgentOrchestrator,
  input: NewTaskInput,
): Promise<NewTaskResult> {
  const manifestPath = input.manifestPath ?? capabilityManifestPath();
  const team = describeTeam(manifestPath).map((member) => member.id);
  for (const [label, agent] of [
    ['owner', input.ownerAgent],
    ['reviewer', input.reviewerAgent],
  ] as const) {
    if (!team.includes(agent)) {
      throw new Error(`${label} ${agent} is not on the team (${team.join(', ') || 'empty'})`);
    }
  }
  if (input.ownerAgent === input.reviewerAgent) {
    throw new Error('builder and reviewer must be different team members');
  }
  if (input.ownedPaths.length === 0) throw new Error('at least one owned path is required');
  if (input.acceptanceCriteria.length === 0) {
    throw new Error('at least one acceptance criterion is required');
  }

  const state = await orchestrator.snapshot();
  if (state.cycle === 'UNASSIGNED') {
    throw new Error('initialize a cycle first: agent-os init --cycle <name>');
  }
  const sourceRepository = path.resolve(input.sourceRepository);
  const baseSha =
    input.baseSha ??
    (
      await execFileAsync('git', ['-C', sourceRepository, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      })
    ).stdout.trim();
  const branch = `agent/${input.id}`;
  const workspace = await provisionWorkerWorkspace({
    taskId: input.id,
    sourceRepository,
    baseSha,
    branch,
    ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
  });
  // Registration can still reject the contract (for example an unknown
  // dependency). Remove the fresh workspace so a corrected retry with the same
  // task id is not blocked by leftovers.
  let task: TaskRecord;
  try {
    task = await orchestrator.registerTask({
      id: input.id,
      cycle: state.cycle,
      title: input.title,
      priority: input.priority ?? 1,
      ownerAgent: input.ownerAgent,
      reviewerAgent: input.reviewerAgent,
      worktree: workspace.workspace,
      gitControlDirectory: workspace.gitControlDirectory,
      branch,
      baseSha: workspace.baseSha,
      dependencies: [...(input.dependencies ?? [])],
      ownedPaths: [...input.ownedPaths],
      acceptanceCriteria: [...input.acceptanceCriteria],
    });
  } catch (error) {
    await fs.rm(path.dirname(workspace.workspace), { recursive: true, force: true });
    throw error;
  }
  await orchestrator.reconcile();
  return {
    task,
    worktree: workspace.workspace,
    gitControlDirectory: workspace.gitControlDirectory,
    branch,
    collectCommand: `git -C ${shellQuote(sourceRepository)} fetch ${shellQuote(workspace.gitControlDirectory)} ${branch}:${branch}`,
  };
}
