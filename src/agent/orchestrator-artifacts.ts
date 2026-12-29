// src/agent/orchestrator-artifacts.ts
import path from 'node:path';

import {
  acceptedReviews,
  agentById,
  commandIsActiveIntegration,
  completeCommand,
  integrationBindingMatches,
  invalidateIntegrationForReview,
  materializeReviewCandidate,
  releaseAgent,
  reviewTruth,
  validationPrompt,
  verifyGitCandidate,
  verifyReviewMaterialization,
  verifyReviewSessionEnvironment,
  addEvent,
} from './orchestrator-review';
import { sameSecret } from './orchestrator-state';
import { captureGitCandidate } from './worker-workspace';

import type {
  AgentArtifact,
  AgentCommand,
  AgentRecord,
  BuilderResultArtifact,
  CommandKind,
  EvidenceRecord,
  IntegrationResultArtifact,
  OrchestrationState,
  ReviewMaterialization,
  ReviewResultArtifact,
  StoredArtifact,
  TaskRecord,
  ValidationResultArtifact,
} from './orchestrator-types';
import type { CapturedCandidate } from './worker-workspace';

export type CreateCommandFn = (
  state: OrchestrationState,
  task: TaskRecord,
  agent: AgentRecord,
  kind: CommandKind,
  prompt: string,
  now: string,
) => AgentCommand;

export interface ArtifactVerificationContext {
  readonly runtimeDir: string;
  readonly now: () => Date;
  readonly evidenceLookup: (id: string) => Promise<EvidenceRecord | undefined>;
}

export interface ArtifactVerificationResult {
  readonly verificationErrors: string[];
  readonly authorizationFailed: boolean;
  readonly capturedCandidate?: CapturedCandidate;
  readonly reviewMaterialization?: ReviewMaterialization;
}

function expectedCommandKinds(kind: AgentArtifact['kind']): readonly CommandKind[] {
  if (kind === 'BUILDER_RESULT') return ['BUILD', 'CORRECTION'];
  if (kind === 'REVIEW_RESULT') return ['REVIEW'];
  if (kind === 'INTEGRATION_RESULT') return ['INTEGRATE'];
  return ['VALIDATE'];
}

function payloadCandidateSha(artifact: AgentArtifact): string {
  if (artifact.kind === 'BUILDER_RESULT') return artifact.resultSha;
  if (artifact.kind === 'REVIEW_RESULT') return artifact.reviewedSha;
  if (artifact.kind === 'INTEGRATION_RESULT') return artifact.sourceSha;
  return artifact.resultSha;
}

async function verifyBuilderArtifact(
  before: OrchestrationState,
  task: TaskRecord,
  artifact: BuilderResultArtifact,
  verificationErrors: string[],
  context: ArtifactVerificationContext,
): Promise<{
  capturedCandidate?: CapturedCandidate;
  reviewMaterialization?: ReviewMaterialization;
}> {
  const builder = agentById(before, task.ownerAgent);
  if (artifact.agent !== task.ownerAgent)
    verificationErrors.push(`builder must be ${task.ownerAgent}`);
  if (artifact.worktree !== task.worktree)
    verificationErrors.push('artifact worktree does not match task');
  if (artifact.branch !== task.branch)
    verificationErrors.push('artifact branch does not match task');
  if (artifact.baseSha !== task.baseSha)
    verificationErrors.push('artifact base SHA does not match task');
  if (
    builder.environment !== undefined &&
    (builder.environment.workspace !== artifact.worktree ||
      builder.environment.branch !== artifact.branch ||
      builder.environment.baseSha !== artifact.baseSha ||
      builder.environment.gitControlDirectory !== task.gitControlDirectory)
  ) {
    verificationErrors.push('builder result does not match its registered execution environment');
  }
  if (artifact.status === 'PASS') {
    verificationErrors.push(
      ...(await verifyGitCandidate({
        worktree: artifact.worktree,
        branch: artifact.branch,
        baseSha: artifact.baseSha,
        resultSha: artifact.resultSha,
        filesChanged: artifact.filesChanged,
        ...(task.gitControlDirectory === undefined
          ? {}
          : { gitControlDirectory: task.gitControlDirectory }),
        ...(task.status === 'CHANGES_REQUIRED' && task.candidateSha !== undefined
          ? { previousSha: task.candidateSha }
          : {}),
      })),
    );
    if (artifact.resultSha === artifact.baseSha)
      verificationErrors.push('builder result must change the base SHA');
    if (verificationErrors.length === 0) {
      const capturedCandidate = await captureGitCandidate({
        taskId: task.id,
        worktree: task.worktree,
        candidateSha: artifact.resultSha,
        storeGitDirectory: path.join(context.runtimeDir, 'object-store.git'),
        ...(task.gitControlDirectory === undefined
          ? {}
          : { gitControlDirectory: task.gitControlDirectory }),
        now: context.now(),
      });
      const reviewMaterialization = await materializeReviewCandidate(
        context.runtimeDir,
        task.id,
        task.generation,
        capturedCandidate,
        context.now().toISOString(),
      );
      return { capturedCandidate, reviewMaterialization };
    }
  } else if (artifact.blockers.length === 0) {
    verificationErrors.push(`${artifact.status} builder result requires blockers`);
  }
  return {};
}

async function verifyReviewArtifact(
  task: TaskRecord,
  command: AgentCommand | undefined,
  agent: AgentRecord | undefined,
  artifact: ReviewResultArtifact,
  verificationErrors: string[],
): Promise<void> {
  const binding = command?.reviewBinding;
  if (binding === undefined) {
    verificationErrors.push('REVIEW_MATERIALIZATION_MISMATCH: review command binding is missing');
  } else if (
    binding.taskId !== artifact.taskId ||
    binding.generation !== artifact.generation ||
    binding.commandId !== artifact.commandId ||
    binding.reviewerAgent !== artifact.agent ||
    binding.reviewerSessionId !== artifact.sessionId ||
    binding.candidateSha !== artifact.reviewedSha ||
    binding.candidateTreeSha !== artifact.candidateTreeSha ||
    binding.materializationId !== artifact.reviewMaterializationId ||
    binding.reviewCheckout !== artifact.reviewCheckout ||
    binding.durableCandidateRef !== artifact.durableCandidateRef ||
    binding.durableStoreGitDirectory !== artifact.durableStoreGitDirectory
  ) {
    verificationErrors.push(
      'REVIEW_MATERIALIZATION_MISMATCH: artifact disagrees with structured command binding',
    );
  }
  verificationErrors.push(...(await verifyReviewMaterialization(task, artifact)));
  if (artifact.agent !== task.reviewerAgent)
    verificationErrors.push(`reviewer must be ${task.reviewerAgent}`);
  if (artifact.agent === task.ownerAgent) verificationErrors.push('builder may not self-approve');
  if (agent?.reviewEnvironment === undefined) {
    verificationErrors.push(
      'CANDIDATE_UNAVAILABLE: reviewer session environment is not registered',
    );
  } else {
    verificationErrors.push(
      ...(await verifyReviewSessionEnvironment(task, agent.reviewEnvironment)),
    );
  }
  if (artifact.reviewedSha !== task.candidateSha)
    verificationErrors.push('reviewed SHA is not the current candidate');
  if (artifact.status === 'PASS' && task.negativeReviewShas.includes(artifact.reviewedSha)) {
    verificationErrors.push(
      'REVIEW_INVALIDATED: candidate SHA has an authoritative negative-review fence',
    );
  }
  if (artifact.status === 'CHANGES_REQUIRED' && artifact.findings.length === 0) {
    verificationErrors.push('CHANGES_REQUIRED review must contain findings');
  }
}

async function verifyIntegrationArtifact(
  before: OrchestrationState,
  task: TaskRecord,
  artifact: IntegrationResultArtifact,
  verificationErrors: string[],
): Promise<void> {
  const integration = task.integration;
  const truth = reviewTruth(before, task);
  if (!truth.eligible) {
    verificationErrors.push(`REVIEW_STATE_CONFLICT: ${truth.reason}`);
  }
  const queueEntry = before.integrationQueue.find(
    (entry) =>
      entry.taskId === task.id &&
      entry.sourceSha === artifact.sourceSha &&
      entry.status === 'INTEGRATING',
  );
  if (queueEntry === undefined) {
    verificationErrors.push('integration candidate is not an active exact-SHA queue entry');
  } else if (!integrationBindingMatches(queueEntry, task, truth)) {
    verificationErrors.push('REVIEW_STATE_CONFLICT: integration review binding is stale');
  }
  if (integration === undefined) verificationErrors.push('task has no integration contract');
  else {
    const integrator = agentById(before, integration.agent);
    if (artifact.agent !== integration.agent)
      verificationErrors.push(`integrator must be ${integration.agent}`);
    if (artifact.worktree !== path.resolve(integration.worktree))
      verificationErrors.push('integration worktree mismatch');
    if (artifact.branch !== integration.branch)
      verificationErrors.push('integration branch mismatch');
    if (
      integrator.environment !== undefined &&
      (integrator.environment.workspace !== artifact.worktree ||
        integrator.environment.branch !== artifact.branch ||
        integrator.environment.gitControlDirectory !== integration.gitControlDirectory)
    ) {
      verificationErrors.push(
        'integration result does not match the integrator execution environment',
      );
    }
  }
  if (artifact.sourceSha !== task.candidateSha)
    verificationErrors.push('integration source is not reviewed candidate');
  if (
    artifact.baseSha !== queueEntry?.expectedPredecessorSha ||
    artifact.baseSha !== (before.integratedSha ?? task.baseSha)
  )
    verificationErrors.push('integration base is not current accepted predecessor');
  if (artifact.status === 'PASS') {
    verificationErrors.push(
      ...(await verifyGitCandidate({
        worktree: artifact.worktree,
        branch: artifact.branch,
        baseSha: artifact.baseSha,
        resultSha: artifact.resultSha,
        filesChanged: artifact.filesChanged,
        ...(integration?.gitControlDirectory === undefined
          ? {}
          : { gitControlDirectory: integration.gitControlDirectory }),
      })),
    );
  } else if (artifact.blockers.length === 0) {
    verificationErrors.push(`${artifact.status} integration result requires blockers`);
  }
}

async function verifyValidationArtifact(
  before: OrchestrationState,
  task: TaskRecord,
  artifact: ValidationResultArtifact,
  verificationErrors: string[],
  evidenceLookup: (id: string) => Promise<EvidenceRecord | undefined>,
): Promise<void> {
  const validation = task.validation;
  if (validation === undefined) verificationErrors.push('task has no validation contract');
  else if (artifact.agent !== validation.agent)
    verificationErrors.push(`validator must be ${validation.agent}`);
  const queueEntry = before.integrationQueue
    .slice()
    .reverse()
    .find((entry) => entry.taskId === task.id && entry.status === 'VALIDATING');
  if (!reviewTruth(before, task).eligible) {
    verificationErrors.push('REVIEW_STATE_CONFLICT: validation candidate lost review truth');
  }
  if (queueEntry?.status !== 'VALIDATING') {
    verificationErrors.push('validation candidate is not in VALIDATING state');
  }
  if (artifact.resultSha !== queueEntry?.resultSha)
    verificationErrors.push('validation SHA is not integrated result');
  if (artifact.status === 'PASS' && validation !== undefined) {
    const evidence = await Promise.all(artifact.evidenceIds.map((id) => evidenceLookup(id)));
    for (const check of validation.checks) {
      const matching = evidence.find(
        (entry) =>
          entry?.state === 'PASS' &&
          entry.identity.candidateSha === artifact.resultSha &&
          entry.identity.checkId === check.checkId &&
          (check.environmentFingerprint === undefined ||
            entry.identity.environmentFingerprint === check.environmentFingerprint),
      );
      if (matching === undefined)
        verificationErrors.push(`missing exact-SHA PASS evidence for ${check.checkId}`);
    }
  } else if (artifact.status !== 'PASS' && artifact.blockers.length === 0) {
    verificationErrors.push(`${artifact.status} validation result requires blockers`);
  }
}

export async function verifyArtifactSubmission(
  before: OrchestrationState,
  task: TaskRecord,
  artifact: AgentArtifact,
  context: ArtifactVerificationContext,
): Promise<ArtifactVerificationResult> {
  const verificationErrors: string[] = [];
  const command = before.commands.find((candidate) => candidate.id === artifact.commandId);
  const expectedKinds = expectedCommandKinds(artifact.kind);
  const agent = before.agents.find((candidate) => candidate.id === artifact.agent);

  if (command === undefined) verificationErrors.push('artifact commandId is unknown');
  else {
    if (command.status !== 'CLAIMED') verificationErrors.push('artifact command is not claimed');
    if (command.taskId !== artifact.taskId)
      verificationErrors.push('artifact command task mismatch');
    if (command.agent !== artifact.agent)
      verificationErrors.push('artifact command agent mismatch');
    if (!expectedKinds.includes(command.kind))
      verificationErrors.push('artifact type does not match command');
    if (command.generation !== artifact.generation)
      verificationErrors.push('artifact generation does not match command');
    if (command.sessionId !== artifact.sessionId)
      verificationErrors.push('artifact session does not match command');
    if (!sameSecret(command.artifactToken, artifact.artifactToken))
      verificationErrors.push('artifact authentication token is invalid');
  }
  if (agent?.sessionId !== artifact.sessionId)
    verificationErrors.push('artifact session is not the registered agent session');
  if (artifact.candidateSha !== payloadCandidateSha(artifact))
    verificationErrors.push('artifact candidateSha does not match its result payload');

  const authorizationFailed = verificationErrors.length > 0;
  let capturedCandidate: CapturedCandidate | undefined;
  let reviewMaterialization: ReviewMaterialization | undefined;

  if (artifact.kind === 'BUILDER_RESULT') {
    const capture = await verifyBuilderArtifact(
      before,
      task,
      artifact,
      verificationErrors,
      context,
    );
    capturedCandidate = capture.capturedCandidate;
    reviewMaterialization = capture.reviewMaterialization;
  } else if (artifact.kind === 'REVIEW_RESULT') {
    await verifyReviewArtifact(task, command, agent, artifact, verificationErrors);
  } else if (artifact.kind === 'INTEGRATION_RESULT') {
    await verifyIntegrationArtifact(before, task, artifact, verificationErrors);
  } else {
    await verifyValidationArtifact(
      before,
      task,
      artifact,
      verificationErrors,
      context.evidenceLookup,
    );
  }

  return {
    verificationErrors,
    authorizationFailed,
    ...(capturedCandidate === undefined ? {} : { capturedCandidate }),
    ...(reviewMaterialization === undefined ? {} : { reviewMaterialization }),
  };
}

export function applyRejectedArtifact(
  state: OrchestrationState,
  currentTask: TaskRecord,
  liveCommand: AgentCommand | undefined,
  artifact: AgentArtifact,
  verificationErrors: readonly string[],
  authorizationFailed: boolean,
  now: string,
  createCommand: CreateCommandFn,
): void {
  if (authorizationFailed) {
    addEvent(state, now, 'ARTIFACT_AUTHORIZATION_REJECTED', verificationErrors.join('; '), {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
    return;
  }
  // The controller authenticated this terminal result but rejected its
  // semantics/evidence. Settle that exact claimed command so restart cannot
  // replay it as active; forged artifacts never reach this branch.
  if (liveCommand?.status === 'CLAIMED') {
    liveCommand.status = 'CANCELLED';
    liveCommand.completedAt = now;
    const resultAgent = state.agents.find((candidate) => candidate.id === artifact.agent);
    if (resultAgent?.currentTask === currentTask.id) {
      releaseAgent(state, resultAgent.id, now);
    }
  }
  if (verificationErrors.some((error) => error.startsWith('REVIEW_STATE_CONFLICT:'))) {
    currentTask.status = 'BLOCKED';
    currentTask.blocker = verificationErrors
      .filter((error) => error.startsWith('REVIEW_STATE_CONFLICT:'))
      .join('; ');
    for (const entry of state.integrationQueue.filter(
      (candidate) =>
        candidate.taskId === currentTask.id &&
        ['QUEUED', 'INTEGRATING', 'VALIDATING'].includes(candidate.status),
    )) {
      entry.status = 'REMOVED';
      entry.failureCode = 'REVIEW_STATE_CONFLICT';
    }
    addEvent(state, now, 'REVIEW_STATE_CONFLICT', currentTask.blocker, {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
  }
  if (
    artifact.kind === 'REVIEW_RESULT' &&
    verificationErrors.some(
      (error) =>
        error.startsWith('REVIEW_MATERIALIZATION_MISMATCH:') ||
        error.startsWith('CANDIDATE_UNAVAILABLE:'),
    )
  ) {
    currentTask.status = 'REVIEW_RETRYABLE';
    currentTask.blocker = verificationErrors.join('; ');
    currentTask.updatedAt = now;
    addEvent(state, now, 'REVIEW_RETRYABLE', currentTask.blocker, {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
  }
  if (artifact.kind === 'BUILDER_RESULT') {
    currentTask.status = 'CHANGES_REQUIRED';
    currentTask.blocker = verificationErrors.join('; ');
    currentTask.updatedAt = now;
    const owner = agentById(state, currentTask.ownerAgent);
    releaseAgent(state, owner.id, now);
    currentTask.generation += 1;
    createCommand(
      state,
      currentTask,
      owner,
      'CORRECTION',
      `CORRECT ${currentTask.id}. Result reconciliation failed:\n${verificationErrors.map((error) => `- ${error}`).join('\n')}\nProduce a new committed SHA and resubmit the complete result artifact.`,
      now,
    );
  }
  addEvent(state, now, 'ARTIFACT_REJECTED', verificationErrors.join('; '), {
    taskId: currentTask.id,
    agent: artifact.agent,
  });
}

function applyAcceptedBuilderArtifact(
  state: OrchestrationState,
  currentTask: TaskRecord,
  artifact: BuilderResultArtifact,
  capturedCandidate: CapturedCandidate | undefined,
  reviewMaterialization: ReviewMaterialization | undefined,
  now: string,
  createCommand: CreateCommandFn,
): void {
  if (artifact.status === 'PASS') {
    for (const priorReview of acceptedReviews(state, currentTask.id)) {
      priorReview.supersededAt = now;
      priorReview.supersededReason = `candidate replaced by ${artifact.resultSha}`;
    }
    for (const entry of state.integrationQueue.filter(
      (candidate) =>
        candidate.taskId === currentTask.id &&
        !['ACCEPTED', 'SUPERSEDED', 'REMOVED'].includes(candidate.status),
    )) {
      entry.status = 'SUPERSEDED';
      entry.reviewSupersessionState = 'SUPERSEDED';
    }
    for (const command of state.commands.filter(
      (candidate) => candidate.taskId === currentTask.id && commandIsActiveIntegration(candidate),
    )) {
      const wasPending = command.status === 'PENDING';
      command.status = 'CANCELLED';
      command.completedAt = now;
      if (wasPending) releaseAgent(state, command.agent, now);
    }
    currentTask.candidateSha = artifact.resultSha;
    if (capturedCandidate === undefined) {
      throw new Error('CAPTURE_INCOMPLETE: builder result lacks durable object capture');
    }
    currentTask.capturedCandidate = capturedCandidate;
    if (reviewMaterialization === undefined) {
      throw new Error('REVIEW_MATERIALIZATION_MISSING: candidate was not materialized');
    }
    currentTask.reviewMaterialization = reviewMaterialization;
    currentTask.status = 'READY_FOR_REVIEW';
    delete currentTask.blocker;
    addEvent(state, now, 'BUILDER_RESULT_ACCEPTED', `${currentTask.id} ready for review`, {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
  } else if (artifact.status === 'BLOCKED') {
    currentTask.status = 'BLOCKED';
    currentTask.blocker = artifact.blockers.join('; ');
    addEvent(state, now, 'TASK_BLOCKED', currentTask.blocker, {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
  } else {
    currentTask.status = 'CHANGES_REQUIRED';
    currentTask.blocker = artifact.blockers.join('; ');
    currentTask.generation += 1;
    const owner = agentById(state, currentTask.ownerAgent);
    createCommand(
      state,
      currentTask,
      owner,
      'CORRECTION',
      `CORRECT ${currentTask.id} after failed builder validation:\n${artifact.blockers.map((blocker) => `- ${blocker}`).join('\n')}\nSubmit a new result SHA.`,
      now,
    );
  }
}

function applyAcceptedReviewArtifact(
  state: OrchestrationState,
  currentTask: TaskRecord,
  stored: StoredArtifact,
  artifact: ReviewResultArtifact,
  now: string,
  createCommand: CreateCommandFn,
): void {
  if (artifact.status === 'CHANGES_REQUIRED' || artifact.status === 'BLOCKED') {
    if (!currentTask.negativeReviewShas.includes(artifact.reviewedSha)) {
      currentTask.negativeReviewShas.push(artifact.reviewedSha);
    }
    invalidateIntegrationForReview(
      state,
      currentTask,
      now,
      `Review ${stored.id} (${artifact.status}) invalidated candidate ${artifact.reviewedSha}`,
    );
  }
  if (artifact.status === 'PASS') {
    currentTask.status = 'REVIEW_PASS';
    delete currentTask.blocker;
    addEvent(state, now, 'REVIEW_PASSED', `${currentTask.id} passed independent review`, {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
  } else if (artifact.status === 'CHANGES_REQUIRED') {
    currentTask.status = 'CHANGES_REQUIRED';
    currentTask.blocker = artifact.findings.map((finding) => finding.summary).join('; ');
    currentTask.generation += 1;
    const owner = agentById(state, currentTask.ownerAgent);
    const findings = artifact.findings
      .map(
        (finding) =>
          `- [${finding.severity}] ${finding.summary}: ${finding.requiredCorrection}${finding.file === undefined ? '' : ` (${finding.file})`}`,
      )
      .join('\n');
    createCommand(
      state,
      currentTask,
      owner,
      'CORRECTION',
      `CORRECT ${currentTask.id} from reviewed SHA ${artifact.reviewedSha}:\n${findings}\nKeep the task contract and produce a new descendant SHA.`,
      now,
    );
    addEvent(
      state,
      now,
      'CORRECTION_ROUTED',
      `${String(artifact.findings.length)} findings routed to ${owner.id}`,
      {
        taskId: currentTask.id,
        agent: owner.id,
      },
    );
  } else {
    currentTask.status = 'BLOCKED';
    currentTask.blocker =
      artifact.findings.map((finding) => finding.summary).join('; ') || 'Reviewer blocked';
    addEvent(state, now, 'REVIEW_BLOCKED', currentTask.blocker, {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
  }
}

function applyAcceptedIntegrationArtifact(
  state: OrchestrationState,
  currentTask: TaskRecord,
  artifact: IntegrationResultArtifact,
  now: string,
  createCommand: CreateCommandFn,
): void {
  const entry = state.integrationQueue
    .slice()
    .reverse()
    .find(
      (candidate) =>
        candidate.taskId === currentTask.id &&
        candidate.sourceSha === artifact.sourceSha &&
        candidate.status === 'INTEGRATING',
    );
  if (entry === undefined)
    throw new Error(`integration result without queue entry: ${currentTask.id}`);
  if (artifact.status === 'PASS') {
    entry.resultSha = artifact.resultSha;
    state.integratedSha = artifact.resultSha;
    if (currentTask.validation === undefined || currentTask.validation.checks.length === 0) {
      entry.status = 'ACCEPTED';
      currentTask.status = 'ACCEPTED';
      currentTask.acceptedSha = artifact.resultSha;
      addEvent(state, now, 'TASK_ACCEPTED', `${currentTask.id} accepted at ${artifact.resultSha}`, {
        taskId: currentTask.id,
      });
    } else {
      entry.status = 'VALIDATING';
      currentTask.status = 'VALIDATING';
      const validator = agentById(state, currentTask.validation.agent);
      createCommand(
        state,
        currentTask,
        validator,
        'VALIDATE',
        validationPrompt(currentTask, artifact.resultSha),
        now,
      );
      addEvent(
        state,
        now,
        'VALIDATION_QUEUED',
        `${currentTask.id} validating ${artifact.resultSha}`,
        {
          taskId: currentTask.id,
        },
      );
    }
  } else {
    entry.status = 'QUEUED';
    currentTask.status = 'BLOCKED';
    currentTask.blocker = artifact.blockers.join('; ');
    addEvent(state, now, 'INTEGRATION_BLOCKED', currentTask.blocker, {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
  }
}

function applyAcceptedValidationArtifact(
  state: OrchestrationState,
  currentTask: TaskRecord,
  artifact: ValidationResultArtifact,
  now: string,
  createCommand: CreateCommandFn,
): void {
  const entry = state.integrationQueue
    .slice()
    .reverse()
    .find(
      (candidate) =>
        candidate.taskId === currentTask.id &&
        candidate.resultSha === artifact.resultSha &&
        candidate.status === 'VALIDATING',
    );
  if (entry === undefined)
    throw new Error(`validation result without queue entry: ${currentTask.id}`);
  if (artifact.status === 'PASS') {
    entry.status = 'ACCEPTED';
    currentTask.status = 'ACCEPTED';
    currentTask.acceptedSha = artifact.resultSha;
    addEvent(state, now, 'TASK_ACCEPTED', `${currentTask.id} accepted with exact-SHA evidence`, {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
  } else {
    currentTask.status = 'CHANGES_REQUIRED';
    currentTask.blocker = artifact.blockers.join('; ');
    currentTask.generation += 1;
    const owner = agentById(state, currentTask.ownerAgent);
    createCommand(
      state,
      currentTask,
      owner,
      'CORRECTION',
      `CORRECT ${currentTask.id} after validation failed at ${artifact.resultSha}:\n${artifact.blockers.map((blocker) => `- ${blocker}`).join('\n')}\nProduce a new candidate SHA for independent re-review.`,
      now,
    );
    addEvent(state, now, 'VALIDATION_FAILED', currentTask.blocker, {
      taskId: currentTask.id,
      agent: artifact.agent,
    });
  }
}

export function applyAcceptedArtifact(
  state: OrchestrationState,
  currentTask: TaskRecord,
  stored: StoredArtifact,
  artifact: AgentArtifact,
  capturedCandidate: CapturedCandidate | undefined,
  reviewMaterialization: ReviewMaterialization | undefined,
  now: string,
  createCommand: CreateCommandFn,
): void {
  completeCommand(state, artifact.commandId, now);
  releaseAgent(state, artifact.agent, now);

  if (artifact.kind === 'BUILDER_RESULT') {
    applyAcceptedBuilderArtifact(
      state,
      currentTask,
      artifact,
      capturedCandidate,
      reviewMaterialization,
      now,
      createCommand,
    );
  } else if (artifact.kind === 'REVIEW_RESULT') {
    applyAcceptedReviewArtifact(state, currentTask, stored, artifact, now, createCommand);
  } else if (artifact.kind === 'INTEGRATION_RESULT') {
    applyAcceptedIntegrationArtifact(state, currentTask, artifact, now, createCommand);
  } else {
    applyAcceptedValidationArtifact(state, currentTask, artifact, now, createCommand);
  }
  currentTask.updatedAt = now;
}
