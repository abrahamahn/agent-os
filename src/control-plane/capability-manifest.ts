// src/control-plane/capability-manifest.ts
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXECUTION_CAPABILITIES = [
  'resource:medium',
  'resource:heavy',
  'validation:broad',
] as const;

export const LIFECYCLE_ROLES = [
  'builder',
  'reviewer',
  'manager',
  'integrator',
  'correctness-fixer',
  'release',
  'incident',
  'control-plane-recovery',
  'orchestrator',
] as const;

export const TASK_RISKS = ['LOW', 'MEDIUM', 'HIGH'] as const;

export const WORKER_RUNNERS = ['codex', 'claude'] as const;

const MAX_CHARTER_BYTES = 32 * 1024;
const ROLE_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

/** Shared role library shipped with Agent OS (`roles/<id>.md`). */
export const BUILT_IN_ROLES_DIRECTORY = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../roles',
);

export type ExecutionCapability = (typeof EXECUTION_CAPABILITIES)[number];
export type LifecycleRole = (typeof LIFECYCLE_ROLES)[number];
export type TaskRisk = (typeof TASK_RISKS)[number];
export type WorkerRunner = (typeof WORKER_RUNNERS)[number];

export interface WorkerCapabilities {
  readonly capabilities: readonly ExecutionCapability[];
  readonly priority?: number;
  readonly lifecycleRoles?: readonly LifecycleRole[];
  readonly reviewRisks?: readonly TaskRisk[];
  readonly ownership?: readonly string[];
  readonly hotspots?: readonly string[];
  /** Shared Agent OS role id, e.g. `frontend-engineer` (see `roles/`). */
  readonly role?: string;
  /** Human role name shown to the model. Defaults to the shared role's heading. */
  readonly title?: string;
  /**
   * Project role notes in Markdown, relative to this manifest's directory. With
   * `role`, they extend the shared charter; without it, they are the whole charter.
   */
  readonly charter?: string;
  /** Model runner for this worker. Defaults to `codex`. */
  readonly runner?: WorkerRunner;
  /** Runner model identifier passed through unchanged. */
  readonly model?: string;
  /** Per-command spend cap in US dollars. Only the `claude` runner enforces one. */
  readonly maxBudgetUsd?: number;
  /** Allow web search and fetch tools. Only the `claude` runner supports it. */
  readonly webAccess?: boolean;
}

/** Role identity and runner selection resolved for one worker at launch time. */
export interface WorkerRole {
  readonly workerId: string;
  readonly runner: WorkerRunner;
  readonly role?: string;
  readonly title?: string;
  readonly charter?: string;
  readonly model?: string;
  readonly maxBudgetUsd?: number;
  readonly webAccess: boolean;
}

export interface CapabilityPhase {
  readonly workers: Readonly<Record<string, WorkerCapabilities>>;
}

export interface CapabilityManifest {
  readonly schemaVersion: 1;
  readonly activePhase: string;
  readonly phases: Readonly<Record<string, CapabilityPhase>>;
}

const DEFAULT_MANIFEST_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../config/capabilities.json',
);

function isCapability(value: unknown): value is ExecutionCapability {
  return typeof value === 'string' && EXECUTION_CAPABILITIES.includes(value as ExecutionCapability);
}

function isLifecycleRole(value: unknown): value is LifecycleRole {
  return typeof value === 'string' && LIFECYCLE_ROLES.includes(value as LifecycleRole);
}

function isTaskRisk(value: unknown): value is TaskRisk {
  return typeof value === 'string' && TASK_RISKS.includes(value as TaskRisk);
}

function isWorkerRunner(value: unknown): value is WorkerRunner {
  return typeof value === 'string' && WORKER_RUNNERS.includes(value as WorkerRunner);
}

function isSingleLineText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    !/[\r\n\0]/u.test(value)
  );
}

function isModelIdentifier(value: unknown): value is string {
  return isSingleLineText(value) && !value.startsWith('-') && !/\s/u.test(value);
}

function validUniqueArray(
  value: unknown,
  predicate: (candidate: unknown) => boolean,
): value is readonly unknown[] {
  return (
    Array.isArray(value) &&
    value.every(predicate) &&
    new Set(value.map((candidate) => String(candidate))).size === value.length
  );
}

function validPaths(value: unknown): value is readonly string[] {
  return validUniqueArray(value, (candidate) => {
    if (typeof candidate !== 'string' || candidate.trim() !== candidate) return false;
    if (candidate === '.') return true;
    return (
      candidate.length > 0 &&
      !candidate.includes('\\') &&
      !candidate.includes('\0') &&
      !candidate.startsWith('/') &&
      !/^[a-z]:/iu.test(candidate) &&
      candidate.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseCapabilityManifest(value: unknown): CapabilityManifest {
  if (!isRecord(value)) throw new Error('capability manifest must be an object');
  const candidate = value;
  if (candidate['schemaVersion'] !== 1) throw new Error('unsupported capability manifest schema');
  const activePhase = candidate['activePhase'];
  if (
    typeof activePhase !== 'string' ||
    activePhase.length === 0 ||
    activePhase.trim() !== activePhase
  ) {
    throw new Error('capability manifest activePhase must not be empty');
  }
  const phases = candidate['phases'];
  if (!isRecord(phases)) {
    throw new Error('capability manifest phases must be an object');
  }
  if (!Object.hasOwn(phases, activePhase)) {
    throw new Error(`capability manifest does not define active phase ${activePhase}`);
  }
  for (const [phaseId, rawPhase] of Object.entries(phases)) {
    if (phaseId.length === 0 || phaseId.trim() !== phaseId || !isRecord(rawPhase)) {
      throw new Error(`invalid capability manifest phase ${phaseId || '(empty)'}`);
    }
    const workers = rawPhase['workers'];
    if (!isRecord(workers)) {
      throw new Error(`capability manifest phase ${phaseId} has no worker map`);
    }
    for (const [worker, rawPolicy] of Object.entries(workers)) {
      if (worker.length === 0 || worker.trim() !== worker || !isRecord(rawPolicy)) {
        throw new Error(`invalid capability policy for worker ${worker || '(empty)'}`);
      }
      const policy = rawPolicy;
      if (!validUniqueArray(policy['capabilities'], isCapability)) {
        throw new Error(`invalid capability policy for worker ${worker}`);
      }
      if (
        policy['priority'] !== undefined &&
        (!Number.isSafeInteger(policy['priority']) || Number(policy['priority']) < 0)
      ) {
        throw new Error(`invalid capability priority for worker ${worker}`);
      }
      if (
        policy['lifecycleRoles'] !== undefined &&
        !validUniqueArray(policy['lifecycleRoles'], isLifecycleRole)
      ) {
        throw new Error(`invalid lifecycle roles for worker ${worker}`);
      }
      if (
        policy['reviewRisks'] !== undefined &&
        !validUniqueArray(policy['reviewRisks'], isTaskRisk)
      ) {
        throw new Error(`invalid review risks for worker ${worker}`);
      }
      if (policy['ownership'] !== undefined && !validPaths(policy['ownership'])) {
        throw new Error(`invalid lifecycle ownership for worker ${worker}`);
      }
      if (policy['hotspots'] !== undefined && !validPaths(policy['hotspots'])) {
        throw new Error(`invalid lifecycle hotspots for worker ${worker}`);
      }
      if (Array.isArray(policy['reviewRisks']) && !Array.isArray(policy['lifecycleRoles'])) {
        throw new Error(`review risks require lifecycle roles for worker ${worker}`);
      }
      if (
        policy['role'] !== undefined &&
        (typeof policy['role'] !== 'string' || !ROLE_ID_PATTERN.test(policy['role']))
      ) {
        throw new Error(`invalid shared role id for worker ${worker}`);
      }
      if (policy['title'] !== undefined && !isSingleLineText(policy['title'])) {
        throw new Error(`invalid role title for worker ${worker}`);
      }
      if (
        policy['charter'] !== undefined &&
        (policy['charter'] === '.' || !validPaths([policy['charter']]))
      ) {
        throw new Error(`invalid role charter path for worker ${worker}`);
      }
      if (policy['runner'] !== undefined && !isWorkerRunner(policy['runner'])) {
        throw new Error(`invalid runner for worker ${worker}`);
      }
      if (policy['model'] !== undefined && !isModelIdentifier(policy['model'])) {
        throw new Error(`invalid runner model for worker ${worker}`);
      }
      if (policy['maxBudgetUsd'] !== undefined) {
        const budget = policy['maxBudgetUsd'];
        if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) {
          throw new Error(`invalid maxBudgetUsd for worker ${worker}`);
        }
        if (policy['runner'] !== 'claude') {
          throw new Error(`maxBudgetUsd requires the claude runner for worker ${worker}`);
        }
      }
      if (policy['webAccess'] !== undefined) {
        if (typeof policy['webAccess'] !== 'boolean') {
          throw new Error(`invalid webAccess for worker ${worker}`);
        }
        if (policy['webAccess'] && policy['runner'] !== 'claude') {
          throw new Error(`webAccess requires the claude runner for worker ${worker}`);
        }
      }
    }
  }
  return value as unknown as CapabilityManifest;
}

export function capabilityManifestPath(): string {
  return process.env['AGENT_OS_CAPABILITIES_PATH'] ?? DEFAULT_MANIFEST_PATH;
}

export function loadCapabilityManifest(path = capabilityManifestPath()): CapabilityManifest {
  return parseCapabilityManifest(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

function readContainedMarkdown(
  directory: string,
  relativePath: string,
  description: string,
): string {
  const root = realpathSync(directory);
  let filePath: string;
  try {
    filePath = realpathSync(resolve(root, relativePath));
  } catch (error) {
    throw new Error(`${description} is unreadable: ${relativePath}`, { cause: error });
  }
  if (!filePath.startsWith(`${root}${sep}`)) {
    throw new Error(`${description} escapes its directory`);
  }
  const text = readFileSync(filePath, 'utf8').trim();
  if (text.length === 0) throw new Error(`${description} is empty`);
  if (Buffer.byteLength(text) > MAX_CHARTER_BYTES) {
    throw new Error(`${description} exceeds ${String(MAX_CHARTER_BYTES)} bytes`);
  }
  return text;
}

function splitHeading(markdown: string): { heading?: string; body: string } {
  const match = /^# (.+)\n+/u.exec(markdown);
  if (match?.[1] === undefined) return { body: markdown };
  return { heading: match[1].trim(), body: markdown.slice(match[0].length).trim() };
}

/** Lists the shared role ids shipped in `roles/`. */
export function builtInRoleIds(directory = BUILT_IN_ROLES_DIRECTORY): string[] {
  return readdirSync(directory)
    .filter((entry) => entry.endsWith('.md'))
    .map((entry) => entry.slice(0, -'.md'.length))
    .filter((entry) => ROLE_ID_PATTERN.test(entry))
    .sort();
}

/**
 * Resolves a worker's role identity from the active phase. Workers absent from
 * the manifest keep the historical behaviour: Codex, no role brief.
 */
export function loadWorkerRole(
  workerId: string,
  manifestPath = capabilityManifestPath(),
  rolesDirectory = BUILT_IN_ROLES_DIRECTORY,
): WorkerRole {
  const policy = workerCapabilities(loadCapabilityManifest(manifestPath), workerId);
  const shared =
    policy?.role === undefined
      ? undefined
      : splitHeading(
          readContainedMarkdown(
            rolesDirectory,
            `${policy.role}.md`,
            `shared role ${policy.role} for worker ${workerId}`,
          ),
        );
  const notes =
    policy?.charter === undefined
      ? undefined
      : readContainedMarkdown(
          dirname(resolve(manifestPath)),
          policy.charter,
          `role charter for worker ${workerId}`,
        );
  const sections = [
    ...(shared === undefined ? [] : [shared.body]),
    ...(notes === undefined ? [] : [shared === undefined ? notes : `PROJECT NOTES\n\n${notes}`]),
  ];
  const title = policy?.title ?? shared?.heading;
  return {
    workerId,
    runner: policy?.runner ?? 'codex',
    ...(policy?.role === undefined ? {} : { role: policy.role }),
    ...(title === undefined ? {} : { title }),
    ...(sections.length === 0 ? {} : { charter: sections.join('\n\n') }),
    ...(policy?.model === undefined ? {} : { model: policy.model }),
    ...(policy?.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: policy.maxBudgetUsd }),
    webAccess: policy?.webAccess === true,
  };
}

export function workerCapabilities(
  manifest: CapabilityManifest,
  workerId: string,
): WorkerCapabilities | undefined {
  return manifest.phases[manifest.activePhase]?.workers[workerId];
}

export function hasCapability(
  manifest: CapabilityManifest,
  workerId: string,
  capability: ExecutionCapability,
): boolean {
  return workerCapabilities(manifest, workerId)?.capabilities.includes(capability) === true;
}

export function workerPriority(manifest: CapabilityManifest, workerId: string): number {
  return workerCapabilities(manifest, workerId)?.priority ?? 0;
}
