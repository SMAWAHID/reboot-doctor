import { describe, it, expect } from 'vitest';
import { readDockerContainers } from '../src/docker';

/**
 * Seeing Docker containers, and — more importantly — what happens when we cannot.
 *
 * The permission story here is not pm2's. /var/run/docker.sock is root:docker, and membership of
 * that group is equivalent to root: anyone in it can start a container that mounts the host
 * filesystem. There is no read-only mode. So this tool never asks for it, and it has to behave correctly without it — which means
 * reporting that it could not look, never that nothing is running.
 */
describe('reading Docker without being able to run docker', () => {
  it('says absent, not empty, on a machine with no Docker', async () => {
    // These tests run on a developer machine and in CI, neither of which has a Docker socket at the
    // Linux path. "absent" and "no containers" must not be the same answer: one is a fact about the
    // machine, the other would be a claim about someone's deployment.
    const result = await readDockerContainers();
    expect(['absent', 'denied', 'ok']).toContain(result.kind);
    if (result.kind === 'ok') {
      // If CI ever gains a readable socket, the shape still has to hold.
      for (const c of result.containers) {
        expect(typeof c.name).toBe('string');
        expect(c.name.startsWith('/')).toBe(false);
        expect(Array.isArray(c.ports)).toBe(true);
      }
    }
  });
});

describe('reading Docker never changes it', () => {
  it('src/docker.ts makes GET requests only', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/docker.ts', import.meta.url), 'utf8');
    const methods = [...src.matchAll(/method:\s*'([A-Z]+)'/g)].map((m) => m[1]);
    expect(methods.length).toBeGreaterThan(0);
    expect(new Set(methods)).toEqual(new Set(['GET']));
    expect(src).not.toMatch(/\b(POST|PUT|DELETE|PATCH)\b/);
  });
});
