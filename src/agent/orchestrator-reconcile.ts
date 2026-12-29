// src/agent/orchestrator-reconcile.ts
import path from 'node:path';

import {
  activeTask,
  addEvent,
  agentById,
  buildPrompt,
  capturedCandidateExists,
  commandIsActiveIntegration,
  git,
  integrationBindingMatches,
  integrationEntryFromReview,
  integrationPrompt,
  pathsOverlap,
  releaseAgent,
  reviewPrompt,
  reviewTruth,
  taskById,
  verifyRegisteredReviewMaterialization,
  verifyReviewSessionEnvironment,
} from './orchestrator-review';
import { sameProcess } from './orchestrator-state';

import type { CreateCommandFn } from './orchestrator-artifacts';
import type {
  AgentCommand,
  AgentRecord,
  OrchestrationState,
  TaskRecord,
} from './orchestrator-types';

async function reconcileExitedIntegrationWorker(
  state: OrchestrationState,
  task: TaskRecord,
  agent: AgentRecord,
  now: string,
): Promise<void> {
  const entry = state.integrationQueue
    .slice()
    .reverse()
    .find((candidate) => candidate.taskId === task.id && candidate.status === 'INTEGRATING');
  const integration = task.integration;
  let unchanged = false;
  let observed = 'integration worktree could not be inspected';
  if (entry !== undefined && integration !== undefined) {
    try {
      const [head, tree, branch, dirty] = await Promise.all([
        git(integration.worktree, ['rev-parse', 'HEAD'], integration.gitControlDirectory),
        git(integration.worktree, ['rev-parse', 'HEAD^{tree}'], integration.gitControlDirectory),
        git(integration.worktree, ['branch', '--show-current'], integration.gitControlDirectory),
        git(integration.worktree, ['status', '--porcelain'], integration.gitControlDirectory),
      ]);
      unchanged =
        head.toLowerCase() === entry.expectedPredecessorSha &&
        branch === integration.branch &&
        dirty.length === 0;
      observed = `HEAD ${head.toLowerCase()} tree ${tree.toLowerCase()} branch ${branch || '(detached)'} clean ${String(dirty.length === 0)}`;
    } catch (error) {
      observed = error instanceof Error ? error.message : String(error);
    }
  }
  releaseAgent(state, agent.id, now);
  if (unchanged && entry !== undefined) {
    entry.status = 'QUEUED';
    task.status = 'READY_FOR_INTEGRATION';
    delete task.blocker;
    addEvent(
      state,
      now,
      'INTEGRATION_RETRY_SAFE',
      `No Git effect observed after worker exit; ${observed}`,
      { taskId: task.id, agent: agent.id },
    );
  } else {
    if (entry !== undefined) {
      entry.status = 'REMOVED';
      entry.failureCode = 'INTEGRATION_OUTCOME_UNKNOWN';
    }
    task.status = 'BLOCKED';
    task.blocker = `INTEGRATION_RECONCILIATION_REQUIRED: ${observed}; do not resume until the Git effect is classified`;
    addEvent(state, now, 'INTEGRATION_RECONCILIATION_REQUIRED', task.blocker, {
      taskId: task.id,
      agent: agent.id,
    });
  }
}

export async function reconcileExitedAgents(
  state: OrchestrationState,
  now: string,
  createCommand: CreateCommandFn,
): Promise<void> {
  for (const agent of state.agents) {
    if (
      agent.pid === undefined ||
      !['WORKING', 'REVIEWING', 'INTEGRATING', 'VALIDATING'].includes(agent.lifecycle) ||
      (await sameProcess(agent.pid, agent.processStartTicks))
    ) {
      continue;
    }
    const active = state.commands.find(
      (command) =>
        command.agent === agent.id &&
        command.taskId === agent.currentTask &&
        command.status === 'CLAIMED',
    );
    if (active !== undefined) {
      active.status = 'CANCELLED';
      const task = taskById(state, active.taskId);
      if (active.kind === 'INTEGRATE') {
        await reconcileExitedIntegrationWorker(state, task, agent, now);
      } else {
        createCommand(
          state,
          task,
          agent,
          active.kind,
          `Resume ${active.kind} for ${task.id} after unexpected process exit. Reconcile the current worktree and do not claim completion without a terminal artifact.\n\n${active.prompt}`,
          now,
        );
        agent.lifecycle = 'DISPATCHED';
      }
    } else {
      releaseAgent(state, agent.id, now);
    }
    delete agent.pid;
    delete agent.processStartTicks;
    addEvent(state, now, 'AGENT_EXITED', `${agent.id} exited; process state reconciled`, {
      ...(active === undefined ? {} : { taskId: active.taskId }),
      agent: agent.id,
    });
  }
}

export function unblockReadyDependencies(state: OrchestrationState, now: string): void {
  for (const task of state.tasks) {
    if (
      task.status === 'BLOCKED' &&
      task.blocker?.startsWith('Waiting for dependencies:') === true &&
      task.dependencies.every((id) => taskById(state, id).status === 'ACCEPTED')
    ) {
      task.status = 'READY';
      delete task.blocker;
      task.updatedAt = now;
      addEvent(state, now, 'DEPENDENCIES_READY', `${task.id} dependencies accepted`, {
        taskId: task.id,
      });
    }
  }
}

export function dispatchReadyTasks(
  state: OrchestrationState,
  now: string,
  createCommand: CreateCommandFn,
): void {
  const orderedTasks = state.tasks
    .filter((task) => task.status === 'READY')
    .sort(
      (left, right) =>
        left.priority - right.priority || left.createdAt.localeCompare(right.createdAt),
    );
  for (const task of orderedTasks) {
    const agent = agentById(state, task.ownerAgent);
    const conflict = state.tasks.find(
      (candidate) =>
        candidate.id !== task.id &&
        activeTask(candidate.status) &&
        pathsOverlap(task.ownedPaths, candidate.ownedPaths),
    );
    if (agent.lifecycle !== 'IDLE' || conflict !== undefined) continue;
    createCommand(state, task, agent, 'BUILD', buildPrompt(task), now);
    task.status = 'DISPATCHED';
    task.updatedAt = now;
  }
}

export async function dispatchPendingReviews(
  state: OrchestrationState,
  now: string,
  createCommand: CreateCommandFn,
): Promise<void> {
  for (const task of state.tasks.filter(
    (candidate) =>
      candidate.status === 'READY_FOR_REVIEW' || candidate.status === 'REVIEW_RETRYABLE',
  )) {
    if ((await verifyRegisteredReviewMaterialization(task)).length > 0) continue;
    const reviewer = agentById(state, task.reviewerAgent);
    if (reviewer.lifecycle !== 'IDLE') continue;
    createCommand(state, task, reviewer, 'REVIEW', reviewPrompt(task), now);
    task.status = 'READY_FOR_REVIEW';
    delete task.blocker;
    task.updatedAt = now;
  }
}

export async function pruneStaleIntegrationQueue(
  state: OrchestrationState,
  now: string,
  runtimeDir: string,
): Promise<void> {
  for (const entry of state.integrationQueue.filter((candidate) =>
    ['QUEUED', 'INTEGRATING', 'VALIDATING'].includes(candidate.status),
  )) {
    const task = taskById(state, entry.taskId);
    const truth = reviewTruth(state, task);
    const bindingConflict = !integrationBindingMatches(entry, task, truth);
    const candidateExists = await capturedCandidateExists(task, runtimeDir);
    const predecessorMatches =
      entry.expectedPredecessorSha === (state.integratedSha ?? task.baseSha);
    if (!bindingConflict && candidateExists && predecessorMatches) continue;
    entry.status = 'REMOVED';
    entry.reviewSupersessionState = 'SUPERSEDED';
    for (const command of state.commands.filter(
      (candidate) => candidate.taskId === task.id && commandIsActiveIntegration(candidate),
    )) {
      const wasPending = command.status === 'PENDING';
      command.status = 'CANCELLED';
      command.completedAt = now;
      if (wasPending) releaseAgent(state, command.agent, now);
    }
    if (!predecessorMatches && !bindingConflict && candidateExists) {
      task.status = 'REVIEW_PASS';
      delete task.blocker;
      addEvent(
        state,
        now,
        'INTEGRATION_PREDECESSOR_ADVANCED',
        `${task.id} will be rebound to ${state.integratedSha ?? task.baseSha}`,
        { taskId: task.id },
      );
    } else if (truth.invalidated === true) {
      entry.failureCode = 'REVIEW_INVALIDATED';
      task.status = truth.verdict === 'CHANGES_REQUIRED' ? 'CHANGES_REQUIRED' : 'BLOCKED';
      task.blocker = `REVIEW_INVALIDATED: ${truth.reason}`;
      addEvent(state, now, 'REVIEW_INVALIDATED', task.blocker, {
        taskId: task.id,
      });
    } else if (truth.conflict || bindingConflict) {
      entry.failureCode = 'REVIEW_STATE_CONFLICT';
      task.status = 'BLOCKED';
      task.blocker = `REVIEW_STATE_CONFLICT: ${truth.conflict ? truth.reason : 'queued integration review binding is stale or incomplete'}`;
      addEvent(state, now, 'REVIEW_STATE_CONFLICT', task.blocker, {
        taskId: task.id,
      });
    } else if (!candidateExists) {
      task.status = 'BLOCKED';
      task.blocker = `CANDIDATE_SHA_MISSING: ${task.candidateSha ?? entry.sourceSha}`;
      addEvent(state, now, 'CANDIDATE_SHA_MISSING', task.blocker, {
        taskId: task.id,
      });
    } else {
      task.status = 'READY_FOR_REVIEW';
      task.blocker = truth.reason;
    }
    task.updatedAt = now;
  }
}

export async function enqueueReviewPassedTasks(
  state: OrchestrationState,
  now: string,
  runtimeDir: string,
): Promise<void> {
  for (const task of state.tasks.filter((candidate) => candidate.status === 'REVIEW_PASS')) {
    if (!task.dependencies.every((id) => taskById(state, id).status === 'ACCEPTED')) continue;
    const truth = reviewTruth(state, task);
    if (!truth.eligible) {
      task.status = truth.conflict ? 'BLOCKED' : 'READY_FOR_REVIEW';
      task.blocker = truth.conflict ? `REVIEW_STATE_CONFLICT: ${truth.reason}` : truth.reason;
      task.updatedAt = now;
      if (truth.conflict) {
        addEvent(state, now, 'REVIEW_STATE_CONFLICT', task.blocker, {
          taskId: task.id,
        });
      }
      continue;
    }
    if (task.candidateSha === undefined) throw new Error('review truth lost its candidate SHA');
    if (!(await capturedCandidateExists(task, runtimeDir))) {
      task.status = 'BLOCKED';
      task.blocker = `CANDIDATE_SHA_MISSING: ${task.candidateSha}`;
      task.updatedAt = now;
      addEvent(state, now, 'CANDIDATE_SHA_MISSING', task.blocker, {
        taskId: task.id,
      });
      continue;
    }
    if (
      state.integrationQueue.some(
        (entry) =>
          entry.taskId === task.id &&
          integrationBindingMatches(entry, task, truth) &&
          !['SUPERSEDED', 'REMOVED'].includes(entry.status),
      )
    ) {
      task.status = 'READY_FOR_INTEGRATION';
      continue;
    }
    state.integrationQueue.push(integrationEntryFromReview(state, task, truth, now));
    task.status = 'READY_FOR_INTEGRATION';
    task.updatedAt = now;
    addEvent(state, now, 'INTEGRATION_QUEUED', `${task.id} queued at ${task.candidateSha}`, {
      taskId: task.id,
    });
  }
}

export function dispatchNextIntegration(
  state: OrchestrationState,
  now: string,
  createCommand: CreateCommandFn,
): void {
  const integrationBusy = state.integrationQueue.some((entry) =>
    ['INTEGRATING', 'VALIDATING'].includes(entry.status),
  );
  const nextIntegration = integrationBusy
    ? undefined
    : state.integrationQueue.find((entry) => {
        if (entry.status !== 'QUEUED') return false;
        const task = taskById(state, entry.taskId);
        return (
          integrationBindingMatches(entry, task, reviewTruth(state, task)) &&
          task.dependencies.every((id) => taskById(state, id).status === 'ACCEPTED')
        );
      });
  if (nextIntegration !== undefined) {
    const task = taskById(state, nextIntegration.taskId);
    const integration = task.integration;
    if (integration !== undefined) {
      const integrator = agentById(state, integration.agent);
      if (integrator.lifecycle === 'IDLE') {
        createCommand(state, task, integrator, 'INTEGRATE', integrationPrompt(state, task), now);
      }
    }
  }
}

export async function verifyReviewClaim(
  state: OrchestrationState,
  task: TaskRecord,
  agent: AgentRecord,
  command: AgentCommand,
  now: string,
): Promise<boolean> {
  const binding = command.reviewBinding;
  const environment = agent.reviewEnvironment;
  const errors: string[] = [];
  if (binding === undefined)
    errors.push('REVIEW_MATERIALIZATION_MISMATCH: command binding is missing');
  if (environment === undefined)
    errors.push('CANDIDATE_UNAVAILABLE: reviewer session is not registered');
  if (binding !== undefined && environment !== undefined) {
    if (
      binding.reviewerSessionId !== agent.sessionId ||
      binding.reviewerSessionId !== environment.sessionId
    )
      errors.push('REVIEW_MATERIALIZATION_MISMATCH: reviewer session does not match command');
    errors.push(...(await verifyReviewSessionEnvironment(task, environment)));
  }
  if (errors.length === 0) return true;
  command.status = 'CANCELLED';
  command.completedAt = now;
  task.status = 'REVIEW_RETRYABLE';
  task.blocker = errors.join('; ');
  task.updatedAt = now;
  releaseAgent(state, agent.id, now);
  addEvent(state, now, 'REVIEW_RETRYABLE', task.blocker, {
    taskId: task.id,
    agent: agent.id,
  });
  return false;
}

export async function verifyIntegrationClaim(
  state: OrchestrationState,
  task: TaskRecord,
  agent: AgentRecord,
  command: AgentCommand,
  now: string,
  runtimeDir: string,
): Promise<boolean> {
  const entry = state.integrationQueue
    .slice()
    .reverse()
    .find((candidate) => candidate.taskId === task.id && candidate.status === 'QUEUED');
  const truth = reviewTruth(state, task);
  const candidateExists = await capturedCandidateExists(task, runtimeDir);
  const dependenciesAccepted = task.dependencies.every(
    (id) => taskById(state, id).status === 'ACCEPTED',
  );
  let integrationEnvironmentReady = false;
  const integration = task.integration;
  if (integration !== undefined) {
    const expectedBase = entry?.expectedPredecessorSha ?? state.integratedSha ?? task.baseSha;
    try {
      const actualRoot = path.resolve(
        await git(
          integration.worktree,
          ['rev-parse', '--show-toplevel'],
          integration.gitControlDirectory,
        ),
      );
      const branch = await git(
        integration.worktree,
        ['branch', '--show-current'],
        integration.gitControlDirectory,
      );
      const head = await git(
        integration.worktree,
        ['rev-parse', 'HEAD'],
        integration.gitControlDirectory,
      );
      const dirty = await git(
        integration.worktree,
        ['status', '--porcelain'],
        integration.gitControlDirectory,
      );
      integrationEnvironmentReady =
        actualRoot === path.resolve(integration.worktree) &&
        branch === integration.branch &&
        head.toLowerCase() === expectedBase &&
        dirty.length === 0;
    } catch {
      integrationEnvironmentReady = false;
    }
  }
  if (
    entry !== undefined &&
    integrationBindingMatches(entry, task, truth) &&
    candidateExists &&
    dependenciesAccepted &&
    entry.expectedPredecessorSha === (state.integratedSha ?? task.baseSha) &&
    integrationEnvironmentReady
  ) {
    return true;
  }
  command.status = 'CANCELLED';
  command.completedAt = now;
  if (entry !== undefined) {
    entry.status = 'REMOVED';
    entry.reviewSupersessionState = 'SUPERSEDED';
    entry.failureCode = truth.invalidated === true ? 'REVIEW_INVALIDATED' : 'REVIEW_STATE_CONFLICT';
  }
  task.status = truth.verdict === 'CHANGES_REQUIRED' ? 'CHANGES_REQUIRED' : 'BLOCKED';
  task.blocker = `${truth.invalidated === true ? 'REVIEW_INVALIDATED' : 'REVIEW_STATE_CONFLICT'}: ${!candidateExists ? 'candidate exact SHA/tree is unavailable in the durable controller store' : !dependenciesAccepted ? 'dependencies are no longer accepted' : entry?.expectedPredecessorSha !== (state.integratedSha ?? task.baseSha) ? 'integration predecessor binding is stale' : !integrationEnvironmentReady ? 'integrator worktree is not clean at the accepted predecessor' : truth.reason}`;
  task.updatedAt = now;
  releaseAgent(state, agent.id, now);
  addEvent(
    state,
    now,
    truth.invalidated === true ? 'REVIEW_INVALIDATED' : 'REVIEW_STATE_CONFLICT',
    task.blocker,
    { taskId: task.id, agent: agent.id },
  );
  return false;
}
