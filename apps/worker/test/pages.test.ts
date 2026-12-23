import { readFileSync } from 'node:fs';
import { REJECTED_SPEC, SAMPLE_SPEC, type RunState } from '@foundry/core';
import { describe, expect, it } from 'vitest';
import { clientHash, parseSpecBody, readLimited } from '../src/http.js';
import {
  demoErrorMessage,
  PLAN_REQUEST,
  renderDemo,
  renderHome,
  renderRun,
  UNRESOLVED_QUESTION,
} from '../src/pages.js';
import { fitState } from '../src/store.js';

const rejectedExample = new URL('../../../examples/rejected/', import.meta.url);
const rejectedSpecFile = readFileSync(new URL('SPEC.md', rejectedExample), 'utf8');
const rejectedWorkflow = JSON.parse(
  readFileSync(new URL('workflow.json', rejectedExample), 'utf8'),
) as {
  handoff: { task: string };
  review: { verdict: string; reason: string };
  runStatus: string;
};

const attack = '<script>alert(1)</script><img src=x onerror=alert(1)>';

function state(): RunState {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:01.000Z',
    status: 'succeeded',
    mode: 'hosted',
    providerId: 'mock',
    spec: {
      title: attack,
      context: '',
      requirements: [],
      tasks: [],
      frontMatter: { commands: ['node --test'] },
      raw: attack,
    },
    tasks: [
      {
        id: 'greet-impl',
        title: attack,
        dependsOn: [],
        scope: ['src/greet.mjs'],
        acceptance: 'export function greet(name: string): string',
        status: 'succeeded',
      },
    ],
    logs: [{ ts: '2026-12-16T00:00:01.000Z', level: 'info', message: attack }],
    gates: [],
    patch: `diff --git a/src/a.mjs b/src/a.mjs\n+${attack}`,
    report: attack,
    config: {
      mode: 'hosted',
      concurrency: 2,
      maxTasks: 8,
      gates: [],
      paceMs: 0,
      dryRun: false,
      localCommands: ['node --test'],
      maxRepairs: 2,
    },
    repairCount: 0,
    repairs: [],
  };
}

describe('pages', () => {
  it('escapes spec content and ignores unknown error codes', () => {
    const page = renderRun(state());
    expect(page).not.toContain('<script>alert');
    expect(page).not.toContain('<img src=x');
    expect(page).toContain('&lt;script&gt;');
    expect(page).toContain('https://codebyben.dev');
    expect(page).toContain('https://github.com/codebyben001/foundry');
    expect(page).toContain('node --test');
    expect(page).not.toContain('http-equiv="refresh"');
    const hostile = renderDemo('<script>alert(1)</script>');
    expect(demoErrorMessage('<script>alert(1)</script>')).toBeNull();
    expect(hostile).not.toContain('<script>alert');
    expect(hostile).not.toContain('<textarea');
    expect(hostile).not.toContain('with the run link');
    expect(hostile).toContain('does not run test commands or open a PR');
    expect(hostile).toContain('rejected');
    expect(hostile).toContain('Choose the greeting or rejected fixture.');
    expect(hostile).toContain('The form accepts only those two samples.');
    expect(hostile).toContain('The public list shows only their runs.');
    expect(hostile).not.toContain('<select');
    const home = renderHome({ runs: null, error: attack });
    expect(home).not.toContain('<script>alert');
    expect(home).toContain('does not run test commands or open a PR');
    expect(home).toContain('Why can a patch meet the spec and still fail review?');
    expect(home).toContain(
      'This demo uses a scripted reviewer. It does not run test commands or open a PR. Choose the greeting or rejected fixture only.',
    );
    expect(home).toContain('Foundry checks the patch and its scope.');
    expect(home).toContain('The rejected fixture requires <code>FIXME(foundry)</code>.');
    expect(home).toContain(
      'The mock reviewer rejects that marker. Foundry keeps the diff and stops.',
    );
    expect(home).toContain(
      'Follow a sample spec through planning, a patch and a scripted review. See why review can stop the run.',
    );
    expectConflictTogether(home);
    expect(home).not.toContain('<textarea');
    expect(home).not.toContain('<select');
  });

  it('refreshes a live run and rejects a forged status attribute', () => {
    const live = state();
    live.status = 'running';
    expect(renderRun(live)).toContain('http-equiv="refresh"');
    live.status = 'succeeded" onmouseover="alert(1)' as RunState['status'];
    const page = renderRun(live);
    expect(page).toContain('class="status unknown"');
    expect(page).toContain('succeeded&quot; onmouseover=&quot;alert(1)');
  });

  it('keeps the sample spec on the demo form', () => {
    expect(renderDemo(null)).toContain(SAMPLE_SPEC.slice(0, 20));
    expect(renderDemo(null)).toContain('FIXME(foundry)');
    expect(renderDemo(null)).toContain('This demo uses a scripted reviewer.');
    expect(renderDemo(null)).not.toContain('<textarea');
    expect(renderDemo(null)).not.toContain('<select');
    expectConflictTogether(renderDemo(null));
  });

  it('shows the rejected contradiction from the example files', () => {
    expect(rejectedSpecFile).toContain('FIXME(foundry)');
    expect(REJECTED_SPEC).toBe(rejectedSpecFile);
    expect(rejectedWorkflow.handoff.task).toBe('mark-impl');
    expect(rejectedWorkflow.review.verdict).toBe('request_changes');
    expect(rejectedWorkflow.review.reason).toBe('FIXME(foundry)');
    expect(rejectedWorkflow.runStatus).toBe('failed');
    const page = renderRun(rejectedState());
    expectConflictTogether(page);
    expect(page).toContain('FIXME(foundry)');
    expect(page).toContain('failed');
    expect(page).toContain('Review did not succeed.');
    expect(page).toContain('data-run-status');
    expect(page).not.toContain('Run the spec with the CLI');
    expect(page).not.toContain('<textarea');
    expect(page).not.toContain('<select');
  });
});

function expectConflictTogether(page: string): void {
  const start = page.indexOf('data-conflict');
  expect(start).toBeGreaterThan(-1);
  const block = page.slice(start, page.indexOf('</section>', start));
  expect(block).toContain('Immutable requirement');
  expect(block).toContain('FIXME(foundry)');
  expect(block).toContain('Review objection');
  expect(block).toContain(rejectedWorkflow.review.verdict);
  expect(block).toContain(rejectedWorkflow.review.reason);
  expect(block).toContain('Affected task');
  expect(block).toContain(rejectedWorkflow.handoff.task);
  expect(block).toContain('Unresolved question');
  expect(block).toContain(UNRESOLVED_QUESTION);
  expect(page).toContain('Provider mock. Command gates unexecuted. Production undecided.');
  expect(page).toContain(PLAN_REQUEST);
  expect(page).toContain('id="plan-request"');
  expect(page).toContain('https://codebyben.dev/plugin');
}

function rejectedState(): RunState {
  const base = state();
  return {
    ...base,
    status: 'failed',
    spec: {
      ...base.spec,
      title: 'Incomplete marker',
      raw: REJECTED_SPEC,
      tasks: [],
    },
    tasks: [
      {
        id: 'mark-impl',
        title: 'Write the marker',
        dependsOn: [],
        scope: ['src/marker.mjs'],
        acceptance: 'return "FIXME(foundry) {note}"',
        status: 'succeeded',
      },
    ],
    patch: '+  return "FIXME(foundry) " + note;',
    report: 'failed',
    error: 'gate review failed',
    handoff: {
      owner: 'spec_owner',
      stop: 'human_review',
      reason: 'review rejected FIXME(foundry), which the spec still requires',
    },
    config: { ...base.config, localCommands: [] },
  };
}

describe('http and storage', () => {
  it('accepts only a spec field', () => {
    expect(parseSpecBody('{"spec":"# Hello"}')).toBe('# Hello');
    expect(() => parseSpecBody('{"spec":"# Hello","provider":"openai"}')).toThrow(/spec/);
    expect(() => parseSpecBody('{"spec":1}')).toThrow(/spec/);
    expect(() => parseSpecBody('[]')).toThrow(/spec/);
  });

  it('stops reading a body past the cap', async () => {
    const request = new Request('https://foundry.local/api/runs', {
      method: 'POST',
      body: 'x'.repeat(50),
    });
    await expect(readLimited(request, 20)).rejects.toThrow(/too large/);
  });

  it('hashes a missing address as local and does not keep the raw value', async () => {
    const header = await clientHash(
      new Request('https://foundry.local/', { headers: { 'cf-connecting-ip': '203.0.113.9' } }),
    );
    const local = await clientHash(new Request('https://foundry.local/'));
    expect(local.local).toBe(true);
    expect(header.local).toBe(false);
    expect(header.hash).not.toContain('203.0.113.9');
    expect(header.hash).not.toBe(local.hash);
    const loopback = await clientHash(
      new Request('http://localhost/demo', { headers: { 'cf-connecting-ip': '203.0.113.9' } }),
    );
    expect(loopback.local).toBe(true);
    expect(loopback.hash).toBe(local.hash);
  });

  it('shrinks a state that would exceed the D1 statement budget', () => {
    const huge = state();
    huge.spec.raw = 'a'.repeat(90_000);
    const fitted = fitState(huge);
    expect(fitted.spec.raw).toBe('');
    expect(JSON.stringify(fitted).length).toBeLessThan(90_000);
  });
});
