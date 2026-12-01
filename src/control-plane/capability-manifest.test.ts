import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  BUILT_IN_ROLES_DIRECTORY,
  builtInRoleIds,
  loadWorkerRole,
  parseCapabilityManifest,
} from './capability-manifest';

function manifest(policy: Record<string, unknown>): unknown {
  return {
    schemaVersion: 1,
    activePhase: 'alpha',
    phases: { alpha: { workers: { worker: policy } } },
  };
}

describe('capability manifest', () => {
  it('accepts unique capabilities, bounded priorities, and repository-relative scopes', () => {
    expect(
      parseCapabilityManifest(
        manifest({
          capabilities: ['resource:medium', 'resource:heavy'],
          priority: 100,
          lifecycleRoles: ['integrator'],
          ownership: ['.', 'src/control-plane', 'fixtures/name..with-dots'],
          hotspots: ['src/agent'],
        }),
      ),
    ).toMatchObject({ activePhase: 'alpha' });
  });

  it.each([
    '../outside',
    'src/../outside',
    '/absolute',
    'C:/absolute',
    'src\\windows',
    'src//nested',
    'src/./nested',
    ' trailing',
    'trailing ',
    'nul\0path',
  ])('rejects unsafe ownership path %j', (ownership) => {
    expect(() =>
      parseCapabilityManifest(manifest({ capabilities: [], ownership: [ownership] })),
    ).toThrow(/ownership/iu);
  });

  it('rejects duplicate capabilities and invalid priorities', () => {
    expect(() =>
      parseCapabilityManifest(manifest({ capabilities: ['resource:medium', 'resource:medium'] })),
    ).toThrow(/capability policy/iu);
    expect(() => parseCapabilityManifest(manifest({ capabilities: [], priority: -1 }))).toThrow(
      /priority/iu,
    );
    expect(() => parseCapabilityManifest(manifest({ capabilities: [], priority: 1.5 }))).toThrow(
      /priority/iu,
    );
  });

  it('validates inactive phases before they can become authoritative', () => {
    expect(() =>
      parseCapabilityManifest({
        schemaVersion: 1,
        activePhase: 'alpha',
        phases: {
          alpha: { workers: { worker: { capabilities: [] } } },
          next: { workers: { worker: { capabilities: ['unknown'] } } },
        },
      }),
    ).toThrow(/capability policy/iu);
  });

  it('rejects arrays and whitespace-padded authority identifiers', () => {
    expect(() =>
      parseCapabilityManifest({ schemaVersion: 1, activePhase: 'alpha', phases: [] }),
    ).toThrow(/phases/iu);
    expect(() =>
      parseCapabilityManifest({
        schemaVersion: 1,
        activePhase: ' alpha ',
        phases: { ' alpha ': { workers: {} } },
      }),
    ).toThrow(/activePhase/iu);
    expect(() =>
      parseCapabilityManifest({
        schemaVersion: 1,
        activePhase: 'alpha',
        phases: { alpha: { workers: { ' worker ': { capabilities: [] } } } },
      }),
    ).toThrow(/capability policy/iu);
  });
});

describe('team roles', () => {
  it('accepts shared roles, project charters, and runner settings', () => {
    expect(
      parseCapabilityManifest(
        manifest({
          capabilities: [],
          role: 'ui-ux-designer',
          title: 'Product Designer',
          charter: 'roles/design-notes.md',
          runner: 'claude',
          model: 'claude-opus-5-5',
          maxBudgetUsd: 3,
          webAccess: true,
        }),
      ),
    ).toMatchObject({ activePhase: 'alpha' });
  });

  it.each([
    [{ role: 'Frontend Engineer' }, /shared role id/iu],
    [{ role: '../escape' }, /shared role id/iu],
    [{ title: ' padded' }, /role title/iu],
    [{ title: 'two\nlines' }, /role title/iu],
    [{ charter: '.' }, /charter path/iu],
    [{ charter: '../outside.md' }, /charter path/iu],
    [{ runner: 'gpt' }, /runner/iu],
    [{ runner: 'codex', model: '--dangerous' }, /model/iu],
    [{ runner: 'codex', maxBudgetUsd: 1 }, /requires the claude runner/iu],
    [{ runner: 'claude', maxBudgetUsd: 0 }, /maxBudgetUsd/iu],
    [{ webAccess: true }, /requires the claude runner/iu],
    [{ runner: 'claude', webAccess: 'yes' }, /webAccess/iu],
  ])('rejects invalid role policy %j', (policy, error) => {
    expect(() => parseCapabilityManifest(manifest({ capabilities: [], ...policy }))).toThrow(error);
  });
});

describe('worker role resolution', () => {
  const directories: string[] = [];

  afterEach(async () => {
    for (const directory of directories.splice(0)) {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  async function profile(workers: Record<string, unknown>, files: Record<string, string> = {}) {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-role-profile-'));
    directories.push(root);
    const manifestPath = path.join(root, 'capabilities.json');
    await fs.writeFile(
      manifestPath,
      JSON.stringify({ schemaVersion: 1, activePhase: 'team', phases: { team: { workers } } }),
    );
    for (const [name, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), body);
    }
    return { root, manifestPath };
  }

  it('ships every shared role with a heading and body', () => {
    const ids = builtInRoleIds();
    expect(ids).toEqual(
      expect.arrayContaining([
        'product-manager',
        'researcher',
        'ui-ux-designer',
        'frontend-engineer',
        'backend-engineer',
        'ai-agent-engineer',
        'platform-engineer',
        'qa-engineer',
        'security-engineer',
        'integrator',
      ]),
    );
    for (const id of ids) {
      const text = readFileSync(path.join(BUILT_IN_ROLES_DIRECTORY, `${id}.md`), 'utf8');
      expect(text).toMatch(/^# \S/u);
      expect(text).toMatch(/Stop and report BLOCKED when/u);
    }
  });

  it('merges the shared role with project notes and defaults to Codex', async () => {
    const { manifestPath } = await profile(
      { fe: { capabilities: [], role: 'frontend-engineer', charter: 'notes/fe.md' } },
      { 'notes/fe.md': 'Use the design tokens package.\n' },
    );
    const role = loadWorkerRole('fe', manifestPath);
    expect(role).toMatchObject({
      workerId: 'fe',
      runner: 'codex',
      role: 'frontend-engineer',
      title: 'Frontend Engineer',
      webAccess: false,
    });
    expect(role.charter).toMatch(/^You build the user interface/u);
    expect(role.charter).toContain('PROJECT NOTES\n\nUse the design tokens package.');
  });

  it('uses a project-only charter as the whole brief', async () => {
    const { manifestPath } = await profile(
      { audio: { capabilities: [], title: 'Audio Engineer', charter: 'roles/audio.md' } },
      { 'roles/audio.md': 'You own fingerprinting.\n' },
    );
    expect(loadWorkerRole('audio', manifestPath)).toMatchObject({
      title: 'Audio Engineer',
      charter: 'You own fingerprinting.',
    });
  });

  it('keeps unknown workers on Codex without a brief', async () => {
    const { manifestPath } = await profile({ fe: { capabilities: [] } });
    expect(loadWorkerRole('someone-else', manifestPath)).toEqual({
      workerId: 'someone-else',
      runner: 'codex',
      webAccess: false,
    });
  });

  it('fails closed on unknown shared roles, missing notes, and escaping symlinks', async () => {
    const outside = await fs.mkdtemp(path.join(tmpdir(), 'agent-role-outside-'));
    directories.push(outside);
    await fs.writeFile(path.join(outside, 'secret.md'), 'not a charter\n');
    const { root, manifestPath } = await profile({
      ghost: { capabilities: [], role: 'chief-vibes-officer' },
      missing: { capabilities: [], charter: 'notes/missing.md' },
      linked: { capabilities: [], charter: 'notes/linked.md' },
      blank: { capabilities: [], charter: 'notes/blank.md' },
    });
    await fs.mkdir(path.join(root, 'notes'), { recursive: true });
    await fs.symlink(path.join(outside, 'secret.md'), path.join(root, 'notes/linked.md'));
    await fs.writeFile(path.join(root, 'notes/blank.md'), '  \n');

    expect(() => loadWorkerRole('ghost', manifestPath)).toThrow(/shared role chief-vibes-officer/u);
    expect(() => loadWorkerRole('missing', manifestPath)).toThrow(/unreadable/u);
    expect(() => loadWorkerRole('linked', manifestPath)).toThrow(/escapes/u);
    expect(() => loadWorkerRole('blank', manifestPath)).toThrow(/empty/u);
  });
});
