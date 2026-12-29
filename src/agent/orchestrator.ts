// src/agent/orchestrator.ts
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import { ValidationEvidenceStore } from '../validation/validation-evidence';

import { HostValidationRunner } from './host-validation';
import {
  applyAcceptedArtifact,
  applyRejectedArtifact,
  verifyArtifactSubmission,
} from './orchestrator-artifacts';
import {
  dispatchNextIntegration,
  dispatchPendingReviews,
  dispatchReadyTasks,
  enqueueReviewPassedTasks,
  pruneStaleIntegrationQueue,
  reconcileExitedAgents,
  unblockReadyDependencies,
  verifyIntegrationClaim,
  verifyReviewClaim,
} from './orchestrator-reconcile';
import {
  addEvent,
  agentById,
  ensureAgent,
  reviewPrompt,
  taskById,
  verifyReviewSessionEnvironment,
} from './orchestrator-review';
import {
  acquireLock,
  defaultRuntimeDirectory,
  fullSha,
  normalizePaths,
  parseAgentArtifact,
  parseReviewSessionEnvironment,
  processStartTicks,
  readState,
  releaseLock,
  requiredText,
  sameSecret,
  stringList,
  trustedDirectory,
  writeState,
} from './orchestrator-state';
import { parseWorkerEnvironment } from './worker-workspace';

import type {
  AgentCommand,
  AgentLifecycle,
  AgentRecord,
  CommandKind,
  EvidenceRecord,
  OrchestrationState,
  OrchestratorOptions,
  ReconcileResult,
  ReviewExecutionBinding,
  StoredArtifact,
  TaskContract,
  TaskRecord,
} from './orchestrator-types';

export class AgentOrchestrator {
  readonly runtimeDir: string;
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private readonly lockPollMs: number;
  private readonly evidenceLookup: (id: string) => Promise<EvidenceRecord | undefined>;
  private readonly allowUnsafeTestRuntime: boolean;

  constructor(options: OrchestratorOptions = {}) {
    this.runtimeDir = path.resolve(options.runtimeDir ?? defaultRuntimeDirectory());
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? randomUUID;
    this.lockPollMs = options.lockPollMs ?? 25;
    this.allowUnsafeTestRuntime = options.allowUnsafeTestRuntime === true;
    this.evidenceLookup =
      options.evidenceLookup ??
      (async (id) => {
        const job = await new ValidationEvidenceStore().job(id);
        if (job !== undefined) return job;
        const hostJob = (
          await new HostValidationRunner({
            runtimeDir: path.join(this.runtimeDir, 'host-validation'),
            allowUnsafeTestRuntime: this.allowUnsafeTestRuntime,
          }).state()
        ).jobs.find((candidate) => candidate.id === id);
        if (hostJob === undefined || (hostJob.status !== 'PASS' && hostJob.status !== 'REUSED')) {
          return undefined;
        }
        return {
          state: 'PASS',
          identity: {
            candidateSha: hostJob.candidateSha,
            checkId: hostJob.checkId,
            environmentFingerprint: hostJob.environmentFingerprint,
          },
        };
      });
  }

  private async withState<T>(
    operation: (state: OrchestrationState, now: string) => Promise<T> | T,
  ): Promise<T> {
    const lock = await acquireLock(this.runtimeDir, this.lockPollMs, this.allowUnsafeTestRuntime);
    try {
      const now = this.now().toISOString();
      const state = await readState(this.runtimeDir, now);
      const result = await operation(state, now);
      await writeState(this.runtimeDir, state);
      return result;
    } finally {
      await releaseLock(lock);
    }
  }

  async snapshot(): Promise<OrchestrationState> {
    return this.withState((state) => structuredClone(state));
  }

  async initialize(cycle: string, integratedSha?: string): Promise<OrchestrationState> {
    return this.withState((state, now) => {
      const normalizedCycle = requiredText(cycle, 'cycle');
      if (
        state.cycle !== 'UNASSIGNED' &&
        state.cycle !== normalizedCycle &&
        state.tasks.length > 0
      ) {
        throw new Error(`cannot replace active cycle ${state.cycle}`);
      }
      state.cycle = normalizedCycle;
      if (integratedSha !== undefined)
        state.integratedSha = fullSha(integratedSha, 'integratedSha');
      addEvent(state, now, 'CYCLE_INITIALIZED', `Cycle ${normalizedCycle} initialized`);
      return structuredClone(state);
    });
  }

  async registerAgent(input: {
    id: string;
    role: string;
    pid?: number;
    sessionId?: string;
    environment?: unknown;
    reviewEnvironment?: unknown;
  }): Promise<AgentRecord> {
    return this.withState(async (state, now) => {
      const id = requiredText(input.id, 'agent id');
      const role = requiredText(input.role, 'agent role');
      let agent = state.agents.find((candidate) => candidate.id === id);
      if (agent === undefined) {
        agent = {
          id,
          role,
          lifecycle: 'IDLE',
          sessionId: input.sessionId ?? `registered:${id}`,
          updatedAt: now,
        };
        state.agents.push(agent);
      } else {
        agent.role = role;
        agent.updatedAt = now;
      }
      if (input.pid !== undefined) {
        if (!Number.isSafeInteger(input.pid) || input.pid <= 0)
          throw new Error('agent pid must be positive');
        agent.pid = input.pid;
        const ticks = await processStartTicks(input.pid);
        if (ticks !== undefined) agent.processStartTicks = ticks;
      }
      if (input.sessionId !== undefined)
        agent.sessionId = requiredText(input.sessionId, 'sessionId');
      if (input.environment !== undefined) {
        const environment = parseWorkerEnvironment(input.environment);
        for (const task of state.tasks.filter((candidate) => candidate.ownerAgent === id)) {
          if (
            environment.workspace !== task.worktree ||
            environment.branch !== task.branch ||
            environment.baseSha !== task.baseSha ||
            environment.gitControlDirectory !== task.gitControlDirectory ||
            (task.environmentId !== undefined && environment.environmentId !== task.environmentId)
          ) {
            throw new Error('agent environment does not match its controller-owned task contract');
          }
        }
        for (const task of state.tasks.filter((candidate) => candidate.integration?.agent === id)) {
          const integration = task.integration;
          if (
            integration === undefined ||
            environment.workspace !== integration.worktree ||
            environment.branch !== integration.branch ||
            environment.gitControlDirectory !== integration.gitControlDirectory
          ) {
            throw new Error(
              'integrator environment does not match its controller-owned integration contract',
            );
          }
        }
        agent.environment = environment;
      }
      if (input.reviewEnvironment !== undefined) {
        const reviewEnvironment = parseReviewSessionEnvironment(input.reviewEnvironment);
        if (agent.sessionId !== reviewEnvironment.sessionId) {
          throw new Error('review session does not match registered agent session');
        }
        const task = state.tasks.find(
          (candidate) =>
            candidate.id === reviewEnvironment.taskId &&
            candidate.reviewerAgent === id &&
            candidate.generation === reviewEnvironment.generation,
        );
        if (task === undefined)
          throw new Error('review session task/generation is not registered to this reviewer');
        const errors = await verifyReviewSessionEnvironment(task, reviewEnvironment);
        if (errors.length > 0) throw new Error(errors.join('; '));
        agent.reviewEnvironment = reviewEnvironment;
      }
      addEvent(state, now, 'AGENT_REGISTERED', `${id} registered as ${role}`, {
        agent: id,
      });
      return structuredClone(agent);
    });
  }

  async registerTask(contract: TaskContract): Promise<TaskRecord> {
    return this.withState(async (state, now) => {
      if (state.cycle === 'UNASSIGNED')
        throw new Error('initialize a cycle before registering tasks');
      const normalizedIntegration =
        contract.integration === undefined
          ? undefined
          : {
              ...contract.integration,
              worktree: await trustedDirectory(
                contract.integration.worktree,
                'integration worktree',
              ),
              ...(contract.integration.gitControlDirectory === undefined
                ? {}
                : {
                    gitControlDirectory: await trustedDirectory(
                      contract.integration.gitControlDirectory,
                      'integration Git control directory',
                    ),
                  }),
            };
      const normalized: TaskRecord = {
        ...contract,
        id: requiredText(contract.id, 'task id'),
        cycle: requiredText(contract.cycle, 'task cycle'),
        title: requiredText(contract.title, 'task title'),
        ownerAgent: requiredText(contract.ownerAgent, 'ownerAgent'),
        reviewerAgent: requiredText(contract.reviewerAgent, 'reviewerAgent'),
        worktree: await trustedDirectory(
          requiredText(contract.worktree, 'worktree'),
          'task worktree',
        ),
        branch: requiredText(contract.branch, 'branch'),
        baseSha: fullSha(contract.baseSha, 'baseSha'),
        ...(contract.gitControlDirectory === undefined
          ? {}
          : {
              gitControlDirectory: await trustedDirectory(
                contract.gitControlDirectory,
                'task Git control directory',
              ),
            }),
        dependencies: stringList(contract.dependencies, 'dependencies'),
        ownedPaths: normalizePaths(stringList(contract.ownedPaths, 'ownedPaths')),
        acceptanceCriteria: stringList(contract.acceptanceCriteria, 'acceptanceCriteria'),
        ...(normalizedIntegration === undefined ? {} : { integration: normalizedIntegration }),
        status: 'READY',
        generation: 0,
        negativeReviewShas: [],
        createdAt: now,
        updatedAt: now,
      };
      if (!Number.isSafeInteger(normalized.priority) || normalized.priority < 0) {
        throw new Error('task priority must be a non-negative integer');
      }
      if (normalized.cycle !== state.cycle) throw new Error(`task cycle must be ${state.cycle}`);
      if (normalized.ownerAgent === normalized.reviewerAgent) {
        throw new Error('builder and reviewer must be independent agents');
      }
      if (state.tasks.some((task) => task.id === normalized.id))
        throw new Error(`duplicate task: ${normalized.id}`);
      if (normalized.dependencies.includes(normalized.id))
        throw new Error('task cannot depend on itself');
      for (const dependency of normalized.dependencies) taskById(state, dependency);
      const owner = ensureAgent(state, normalized.ownerAgent, 'Builder', now);
      ensureAgent(state, normalized.reviewerAgent, 'Reviewer', now);
      if (
        owner.environment !== undefined &&
        (owner.environment.workspace !== normalized.worktree ||
          owner.environment.branch !== normalized.branch ||
          owner.environment.baseSha !== normalized.baseSha ||
          owner.environment.gitControlDirectory !== normalized.gitControlDirectory ||
          (normalized.environmentId !== undefined &&
            owner.environment.environmentId !== normalized.environmentId))
      ) {
        throw new Error('task contract does not match the builder execution environment');
      }
      if (normalized.integration !== undefined) {
        ensureAgent(state, normalized.integration.agent, 'Integrator', now);
      }
      if (normalized.validation !== undefined) {
        ensureAgent(state, normalized.validation.agent, 'Validator', now);
      }
      if (normalized.supersedes !== undefined) {
        const superseded = taskById(state, normalized.supersedes);
        if (superseded.status === 'ACCEPTED')
          throw new Error('accepted tasks cannot be superseded');
        superseded.status = 'SUPERSEDED';
        superseded.updatedAt = now;
        for (const command of state.commands.filter((entry) => entry.taskId === superseded.id)) {
          if (command.status === 'PENDING' || command.status === 'CLAIMED')
            command.status = 'CANCELLED';
        }
        for (const entry of state.integrationQueue.filter(
          (candidate) => candidate.taskId === superseded.id,
        )) {
          entry.status = 'SUPERSEDED';
        }
        addEvent(state, now, 'TASK_SUPERSEDED', `${superseded.id} superseded by ${normalized.id}`, {
          taskId: superseded.id,
        });
      }
      if (!normalized.dependencies.every((id) => taskById(state, id).status === 'ACCEPTED')) {
        normalized.status = 'BLOCKED';
        normalized.blocker = `Waiting for dependencies: ${normalized.dependencies
          .filter((id) => taskById(state, id).status !== 'ACCEPTED')
          .join(', ')}`;
      }
      state.tasks.push(normalized);
      addEvent(state, now, 'TASK_REGISTERED', `${normalized.id} registered`, {
        taskId: normalized.id,
      });
      return structuredClone(normalized);
    });
  }

  async requestIndependentReview(taskId: string, reason: string): Promise<AgentCommand> {
    return this.withState((state, now) => {
      const task = taskById(state, requiredText(taskId, 'taskId'));
      if (task.candidateSha === undefined || task.capturedCandidate === undefined) {
        throw new Error('independent review requires a durably captured candidate');
      }
      const reviewer = agentById(state, task.reviewerAgent);
      if (reviewer.lifecycle !== 'IDLE') throw new Error('assigned reviewer is not idle');
      const command = this.createCommand(
        state,
        task,
        reviewer,
        'REVIEW',
        `${reviewPrompt(task)}\n\nCONTROLLER REVIEW REASON: ${requiredText(reason, 'reason')}`,
        now,
      );
      task.status = 'READY_FOR_REVIEW';
      task.updatedAt = now;
      return structuredClone(command);
    });
  }

  private createCommand(
    state: OrchestrationState,
    task: TaskRecord,
    agent: AgentRecord,
    kind: CommandKind,
    prompt: string,
    now: string,
  ): AgentCommand {
    const existing = state.commands.find(
      (command) =>
        command.taskId === task.id &&
        command.agent === agent.id &&
        command.kind === kind &&
        command.generation === task.generation &&
        (command.status === 'PENDING' || command.status === 'CLAIMED'),
    );
    if (existing !== undefined) return existing;
    const commandId = this.idFactory();
    const sessionId = agent.sessionId ?? `registered:${agent.id}`;
    const artifactToken = randomUUID();
    const materialization = task.reviewMaterialization;
    if (kind === 'REVIEW' && materialization === undefined) {
      throw new Error('REVIEW_MATERIALIZATION_MISMATCH: review command has no materialization');
    }
    const reviewBinding: ReviewExecutionBinding | undefined =
      kind === 'REVIEW' && materialization !== undefined
        ? {
            taskId: task.id,
            generation: task.generation,
            commandId,
            reviewerAgent: agent.id,
            reviewerSessionId: sessionId,
            candidateSha: materialization.candidateSha,
            candidateTreeSha: materialization.candidateTreeSha,
            durableCandidateRef: materialization.durableCandidateRef,
            durableStoreGitDirectory: materialization.durableStoreGitDirectory,
            materializationId: materialization.id,
            reviewCheckout: materialization.checkout,
            gitControlDirectory: materialization.gitControlDirectory,
          }
        : undefined;
    const command: AgentCommand = {
      id: commandId,
      taskId: task.id,
      agent: agent.id,
      kind,
      status: 'PENDING',
      generation: task.generation,
      sessionId,
      artifactToken,
      prompt: `${prompt}\n\nRESULT AUTHORITY: submit through the controller interface with commandId ${commandId}, generation ${String(task.generation)}, sessionId ${sessionId}, artifactToken ${artifactToken}, a unique idempotencyKey, artifactType matching kind, and the exact candidateSha. Workers cannot write controller state directly.`,
      createdAt: now,
      ...(reviewBinding === undefined ? {} : { reviewBinding }),
    };
    state.commands.push(command);
    agent.lifecycle = 'DISPATCHED';
    agent.currentTask = task.id;
    agent.updatedAt = now;
    addEvent(state, now, 'COMMAND_ISSUED', `${kind} issued to ${agent.id}`, {
      taskId: task.id,
      agent: agent.id,
    });
    return command;
  }

  async reconcile(): Promise<ReconcileResult> {
    return this.withState(async (state, now) => {
      const initialSequence = state.sequence;
      const initialCommandIds = new Set(state.commands.map((command) => command.id));
      const issueCommand = this.createCommand.bind(this);

      await reconcileExitedAgents(state, now, issueCommand);
      unblockReadyDependencies(state, now);
      dispatchReadyTasks(state, now, issueCommand);
      await dispatchPendingReviews(state, now, issueCommand);
      await pruneStaleIntegrationQueue(state, now, this.runtimeDir);
      await enqueueReviewPassedTasks(state, now, this.runtimeDir);
      dispatchNextIntegration(state, now, issueCommand);

      return {
        changed: state.sequence !== initialSequence,
        commandsCreated: state.commands
          .filter((command) => !initialCommandIds.has(command.id))
          .map((command) => structuredClone(command)),
        events: state.events
          .filter((event) => event.sequence > initialSequence)
          .map((event) => structuredClone(event)),
      };
    });
  }

  async claimNextCommand(agentId: string): Promise<AgentCommand | undefined> {
    return this.withState(async (state, now) => {
      const agent = agentById(state, requiredText(agentId, 'agent id'));
      const command = state.commands.find(
        (candidate) => candidate.agent === agent.id && candidate.status === 'PENDING',
      );
      if (command === undefined) return undefined;
      const task = taskById(state, command.taskId);
      if (
        command.kind === 'REVIEW' &&
        !(await verifyReviewClaim(state, task, agent, command, now))
      ) {
        return undefined;
      }
      if (
        command.kind === 'INTEGRATE' &&
        !(await verifyIntegrationClaim(state, task, agent, command, now, this.runtimeDir))
      ) {
        return undefined;
      }
      command.status = 'CLAIMED';
      command.claimedAt = now;
      const lifecycle: AgentLifecycle =
        command.kind === 'REVIEW'
          ? 'REVIEWING'
          : command.kind === 'INTEGRATE'
            ? 'INTEGRATING'
            : command.kind === 'VALIDATE'
              ? 'VALIDATING'
              : 'WORKING';
      agent.lifecycle = lifecycle;
      agent.currentTask = task.id;
      agent.updatedAt = now;
      task.status =
        command.kind === 'REVIEW'
          ? 'REVIEWING'
          : command.kind === 'INTEGRATE'
            ? 'INTEGRATING'
            : command.kind === 'VALIDATE'
              ? 'VALIDATING'
              : 'WORKING';
      task.updatedAt = now;
      const queueEntry = state.integrationQueue
        .slice()
        .reverse()
        .find((entry) => entry.taskId === task.id && entry.status === 'QUEUED');
      if (command.kind === 'INTEGRATE' && queueEntry !== undefined)
        queueEntry.status = 'INTEGRATING';
      addEvent(state, now, 'COMMAND_CLAIMED', `${command.kind} claimed by ${agent.id}`, {
        taskId: task.id,
        agent: agent.id,
      });
      return structuredClone(command);
    });
  }

  async submitArtifact(input: unknown): Promise<StoredArtifact> {
    const artifact = parseAgentArtifact(input);
    const before = await this.snapshot();
    const task = taskById(before, artifact.taskId);
    const identicalReplay = before.artifacts.find(
      (stored) => stored.artifact.idempotencyKey === artifact.idempotencyKey,
    );
    if (identicalReplay !== undefined) {
      if (JSON.stringify(identicalReplay.artifact) !== JSON.stringify(artifact)) {
        throw new Error('IDEMPOTENCY_CONFLICT: key was already used for different artifact bytes');
      }
      return structuredClone(identicalReplay);
    }

    const { verificationErrors, authorizationFailed, capturedCandidate, reviewMaterialization } =
      await verifyArtifactSubmission(before, task, artifact, {
        runtimeDir: this.runtimeDir,
        now: this.now,
        evidenceLookup: this.evidenceLookup,
      });

    return this.withState((state, now) => {
      const concurrentReplay = state.artifacts.find(
        (stored) => stored.artifact.idempotencyKey === artifact.idempotencyKey,
      );
      if (concurrentReplay !== undefined) {
        if (JSON.stringify(concurrentReplay.artifact) !== JSON.stringify(artifact)) {
          throw new Error('IDEMPOTENCY_CONFLICT: key was concurrently reused');
        }
        return structuredClone(concurrentReplay);
      }
      const currentTask = taskById(state, artifact.taskId);
      const liveCommand = state.commands.find((candidate) => candidate.id === artifact.commandId);
      if (
        verificationErrors.length === 0 &&
        (liveCommand === undefined ||
          liveCommand.status !== 'CLAIMED' ||
          liveCommand.taskId !== artifact.taskId ||
          liveCommand.agent !== artifact.agent ||
          liveCommand.generation !== artifact.generation ||
          !sameSecret(liveCommand.artifactToken, artifact.artifactToken))
      ) {
        verificationErrors.push('artifact command changed during verification');
      }
      const stored: StoredArtifact = {
        id: this.idFactory(),
        sequence: state.artifacts.length + 1,
        artifact,
        taskGeneration: currentTask.generation,
        verification: verificationErrors.length === 0 ? 'ACCEPTED' : 'REJECTED',
        verificationErrors,
        receivedAt: now,
      };
      state.artifacts.push(stored);
      const issueCommand = this.createCommand.bind(this);
      if (verificationErrors.length > 0) {
        applyRejectedArtifact(
          state,
          currentTask,
          liveCommand,
          artifact,
          verificationErrors,
          authorizationFailed,
          now,
          issueCommand,
        );
        return structuredClone(stored);
      }

      applyAcceptedArtifact(
        state,
        currentTask,
        stored,
        artifact,
        capturedCandidate,
        reviewMaterialization,
        now,
        issueCommand,
      );
      return structuredClone(stored);
    });
  }

  async ingestInbox(): Promise<{ accepted: string[]; rejected: string[] }> {
    const inbox = path.join(this.runtimeDir, 'inbox');
    const archive = path.join(this.runtimeDir, 'archive');
    const rejectedDirectory = path.join(this.runtimeDir, 'rejected');
    await Promise.all([
      fs.mkdir(inbox, { recursive: true, mode: 0o700 }),
      fs.mkdir(archive, { recursive: true, mode: 0o700 }),
      fs.mkdir(rejectedDirectory, { recursive: true, mode: 0o700 }),
    ]);
    const accepted: string[] = [];
    const rejected: string[] = [];
    const entries = (await fs.readdir(inbox)).filter((entry) => entry.endsWith('.json')).sort();
    for (const entry of entries) {
      const source = path.join(inbox, entry);
      try {
        const artifact = JSON.parse(await fs.readFile(source, 'utf8')) as unknown;
        const stored = await this.submitArtifact(artifact);
        const destination = path.join(
          stored.verification === 'ACCEPTED' ? archive : rejectedDirectory,
          `${stored.id}-${entry}`,
        );
        await fs.rename(source, destination);
        (stored.verification === 'ACCEPTED' ? accepted : rejected).push(entry);
      } catch (error) {
        const destination = path.join(rejectedDirectory, `${this.idFactory()}-${entry}`);
        await fs.rename(source, destination);
        await fs.writeFile(
          `${destination}.error.json`,
          `${JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`,
          { mode: 0o600 },
        );
        rejected.push(entry);
      }
    }
    return { accepted, rejected };
  }

  async founderBrief(markRead = false): Promise<string> {
    return this.withState((state, now) => {
      const counts = new Map<string, number>();
      for (const task of state.tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
      const agents = new Map<string, number>();
      for (const agent of state.agents)
        agents.set(agent.lifecycle, (agents.get(agent.lifecycle) ?? 0) + 1);
      const blockers = state.tasks.filter((task) => task.status === 'BLOCKED');
      const recent = state.events.filter((event) => event.sequence > state.lastBriefSequence);
      const founderNeeded = blockers.filter((task) =>
        task.blocker?.startsWith('FOUNDER_DECISION:'),
      );
      const critical = state.tasks
        .filter((task) => !['ACCEPTED', 'SUPERSEDED'].includes(task.status))
        .sort((left, right) => left.priority - right.priority)[0];
      const milestones = recent
        .filter((event) =>
          ['REVIEW_PASSED', 'TASK_ACCEPTED', 'INTEGRATION_QUEUED', 'VALIDATION_FAILED'].includes(
            event.type,
          ),
        )
        .map((event) => event.detail);
      const corrections = recent
        .filter((event) => event.type === 'CORRECTION_ROUTED')
        .map((event) => event.detail);
      const risks = blockers.filter(
        (task) => task.blocker?.startsWith('FOUNDER_DECISION:') !== true,
      );
      const lines = [
        state.cycle,
        `${String(state.tasks.filter((task) => task.status === 'ACCEPTED').length)}/${String(state.tasks.length)} tasks accepted`,
        `Agents: ${[...agents.entries()].map(([status, count]) => `${status} ${String(count)}`).join(' · ') || 'none registered'}`,
        `Flow: review ${String(counts.get('READY_FOR_REVIEW') ?? 0)} · correction ${String(counts.get('CHANGES_REQUIRED') ?? 0)} · integration ${String(counts.get('READY_FOR_INTEGRATION') ?? 0)} · validating ${String(counts.get('VALIDATING') ?? 0)} · blocked ${String(blockers.length)}`,
        `Milestones: ${milestones.join('; ') || 'none since prior brief'}`,
        `Corrections issued: ${corrections.join('; ') || 'none since prior brief'}`,
        `Integration: ${state.integratedSha ?? 'not set'} · queued ${String(state.integrationQueue.filter((entry) => entry.status === 'QUEUED').length)}`,
        `Critical path: ${critical === undefined ? 'complete' : `${critical.id} (${critical.status})`}`,
        `Risks: ${risks.length === 0 ? 'NONE' : risks.map((task) => `${task.id}: ${task.blocker ?? 'blocked'}`).join('; ')}`,
        `Deferred: ${String(state.tasks.filter((task) => task.status === 'SUPERSEDED').length)} superseded task(s)`,
        `Needs founder: ${founderNeeded.length === 0 ? 'NONE' : founderNeeded.map((task) => `${task.id}: ${task.blocker ?? 'decision details missing'}`).join('; ')}`,
      ];
      const brief = lines.join('\n');
      if (markRead) {
        state.lastBriefSequence = state.sequence;
        state.updatedAt = now;
      }
      return brief;
    });
  }

  async writeFounderBrief(): Promise<string> {
    const brief = await this.founderBrief(true);
    const temporary = path.join(this.runtimeDir, `.founder-brief-${String(process.pid)}.tmp`);
    await fs.writeFile(temporary, `${brief}\n`, { mode: 0o600 });
    await fs.rename(temporary, path.join(this.runtimeDir, 'founder-brief.txt'));
    return brief;
  }

  async supervise(options: {
    intervalMs: number;
    heartbeatMs: number;
    signal?: AbortSignal;
    onBrief?: (brief: string) => void;
  }): Promise<void> {
    if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 100) {
      throw new Error('supervisor interval must be an integer of at least 100ms');
    }
    if (!Number.isSafeInteger(options.heartbeatMs) || options.heartbeatMs < options.intervalMs) {
      throw new Error('heartbeat must be an integer no shorter than the supervisor interval');
    }
    let lastBrief = 0;
    while (options.signal?.aborted !== true) {
      const inbox = await this.ingestInbox();
      const reconciliation = await this.reconcile();
      const now = Date.now();
      if (
        reconciliation.changed ||
        inbox.accepted.length > 0 ||
        inbox.rejected.length > 0 ||
        now - lastBrief >= options.heartbeatMs
      ) {
        const brief = await this.writeFounderBrief();
        options.onBrief?.(brief);
        lastBrief = now;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, options.intervalMs));
    }
  }
}
