import { describe, expect, it, vi } from 'vitest';

// The public history route does not need real Durable Objects. Keep the Worker,
// D1 read path and HTML renderers real, and provide only inert class exports.
vi.mock('../src/actor.js', () => ({ RunActor: class {} }));
vi.mock('../src/limiter.js', () => ({ RateLimiter: class {} }));

import worker from '../src/index.js';

describe('public history recovery', () => {
  for (const path of ['/', '/runs']) {
    it(`${path} displays a harmless recovery message when the fixture query fails`, async () => {
      const all = vi.fn().mockRejectedValue(new Error('synthetic unavailable database'));
      const bind = vi.fn().mockReturnValue({ all });
      const prepare = vi.fn().mockReturnValue({ bind });
      const take = vi.fn().mockResolvedValue({ allowed: true, retryAfterMs: 0 });
      const env = {
        DB: { prepare },
        RATE_LIMITER: { getByName: vi.fn().mockReturnValue({ take }) },
      } as unknown as Env;
      const response = await worker.fetch(new Request(`https://foundry.example${path}`), env);
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).toContain('Run history is temporarily unavailable. Please try again later.');
      expect(body).not.toContain('purge-non-fixture');
      expect(body).not.toContain('0002_fixture.sql');
      expect(body).not.toContain('synthetic unavailable database');
      if (path === '/runs') {
        expect(body).toContain('Only published fixture runs appear in this list.');
        expect(body).not.toContain('Other specs are not stored');
      }
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(prepare.mock.calls[0]?.[0]).toMatch(/^SELECT[\s\S]*WHERE fixture = 1/);
      expect(all).toHaveBeenCalledTimes(1);
    });
  }
});
