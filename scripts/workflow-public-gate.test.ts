import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as yamlLoad } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = join(ROOT, '.github', 'workflows');
const files = readdirSync(WORKFLOWS)
  .filter((f) => /\.ya?ml$/.test(f))
  .sort();

function workflow(path: string): string {
  return readFileSync(join(WORKFLOWS, path), 'utf8');
}

function pullRequestBlock(text: string): string | null {
  const match = text.match(/^ {2}pull_request:\s*\n([\s\S]*?)(?=^ {2}[a-zA-Z_]+:\s*$)/m);
  return match?.[1] ?? null;
}

describe('source-public workflow invariants', () => {
  it.each(files)('%s is valid YAML before GitHub can evaluate its triggers', (file) => {
    expect(() => yamlLoad(workflow(file))).not.toThrow();
  });

  it.each(files)(
    '%s does not hide a required PR check behind trigger-level path filters',
    (file) => {
      const block = pullRequestBlock(workflow(file));
      if (block === null) return;
      expect(block).not.toMatch(/^ {4}paths(?:-ignore)?:/m);
    },
  );

  it.each(files)('%s pins first-party checkout/setup actions to immutable commit SHAs', (file) => {
    const refs = [
      ...workflow(file).matchAll(/uses:\s+(actions\/(?:checkout|setup-node)@([^\s#]+))/g),
    ];
    for (const [, full, ref] of refs) {
      expect(full).toBeDefined();
      expect(ref).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it.each(files)('%s never leaves a checkout token in .git/config', (file) => {
    // A persisted token is readable by every later step and by anything that
    // uploads the workspace (zizmor `artipacked`, OpenSSF Token-Permissions).
    const text = workflow(file);
    const steps = text.split(/^\s*- /m).filter((step) => /uses:\s+actions\/checkout@/.test(step));
    for (const step of steps) expect(step).toMatch(/persist-credentials:\s*false/);
  });

  it.each(files)('%s pins the runner image instead of following ubuntu-latest', (file) => {
    // `ubuntu-latest` moved to 26.04 without notice and the sandbox/AppArmor
    // set-up is image-specific; bump the label on purpose, in a PR.
    expect(workflow(file)).not.toMatch(/runs-on:\s*ubuntu-latest\b/);
  });

  it('seeds the npm cache in the dev scope with the key setup-node computes', () => {
    const warm = workflow('cache-warm.yml');
    expect(warm).toMatch(/branches:\s*\[dev\]/);
    expect(warm).toContain('cache: npm');
    expect(warm).toContain('package-lock.json');
    expect(warm).not.toMatch(/^ {2}pull_request:/m);
  });

  it('runs DCO before the expensive verification job', () => {
    const ci = workflow('ci.yml');
    expect(ci).toContain('\n  dco:\n');
    expect(ci).toMatch(/\n {2}verifica:\n {4}needs: dco\n/);
    expect(ci).toContain('scripts/check-dco.ts');
  });
});

describe('required check names survive sharding', () => {
  const ci = workflow('ci.yml');
  const job = (name: string) =>
    ci.match(new RegExp(`\\n {2}${name}:\\n((?: {4}.*\\n|\\s*\\n|\\s*#.*\\n)*)`))?.[1] ?? '';

  it('carries the required name `accettazione` on an aggregate that always runs', () => {
    const aggregate = job('accettazione');
    expect(aggregate).toMatch(/^ {4}if: always\(\)$/m);
    expect(aggregate).toMatch(/needs: \[dco, accettazione-plan, accettazione-shard\]/);
    expect(aggregate).not.toMatch(/matrix:/);
  });

  it('never gives a matrix job a name that a required check could collide with', () => {
    const shard = job('accettazione-shard');
    expect(shard).toMatch(/^ {4}name: accettazione-shard \(/m);
    expect(shard).toMatch(/matrix:/);
  });

  it('keeps `verifica` a single plain job (its name is the check)', () => {
    expect(job('verifica')).not.toMatch(/matrix:/);
    expect(job('verifica')).not.toMatch(/^ {4}name:/m);
  });
});

describe('merge queue readiness', () => {
  const required = ['ci.yml', 'collegamenti.yml', 'install.yml', 'strumenti.yml'];

  it.each(required)('%s reports its required check on merge queue groups', (file) => {
    const text = workflow(file);
    const match = text.match(/^ {2}merge_group:\s*\n([\s\S]*?)(?=^ {2}[a-zA-Z_]+:\s*$)/m);
    expect(match).not.toBeNull();
    expect(match?.[1]).toContain('types: [checks_requested]');
    expect(match?.[1]).not.toMatch(/^ {4}(?:paths|branches)(?:-ignore)?:/m);
  });

  it.each(required)(
    '%s never reads a pull_request SHA without the merge_group fallback',
    (file) => {
      for (const line of workflow(file).split('\n')) {
        if (/github\.event\.pull_request\.(?:base|head)\.sha/.test(line))
          expect(line).toMatch(/github\.event\.merge_group\.(?:base|head)_sha/);
      }
    },
  );

  it('checks DCO on queue groups with read access to check runs', () => {
    const ci = workflow('ci.yml');
    expect(ci).toContain("if: github.event_name == 'merge_group'");
    expect(ci).toContain('scripts/check-dco.ts --merge-group "$BASE_SHA" "$HEAD_SHA"');
    expect(ci).toMatch(
      /\n {2}dco:\n(?: {4}.*\n)*? {4}permissions:\n {6}contents: read\n {6}checks: read\n/,
    );
  });
});

describe('non-required workflows stay out of the gate and out of secrets', () => {
  const REQUIRED = ['dco', 'verifica', 'accettazione', 'install', 'collegamenti', 'strumenti'];
  const jobNames = (text: string) =>
    [...text.matchAll(/^ {2}([a-z][a-z0-9-]*):\s*$/gm)]
      .map((m) => m[1])
      .filter((n) => n !== 'branches');

  it.each(['extended.yml', 'release-gate.yml', 'zizmor.yml'])('%s reads no secret', (f) => {
    expect(workflow(f)).not.toMatch(/secrets\./);
  });

  it.each(['extended.yml', 'release-gate.yml', 'zizmor.yml'])(
    '%s has no job whose name could be mistaken for a required check',
    (f) => {
      const jobsSection = workflow(f).split(/^jobs:\s*$/m)[1] ?? '';
      for (const name of jobNames(jobsSection)) expect(REQUIRED).not.toContain(name);
    },
  );

  it('keeps extended out of the merge queue and off pull requests', () => {
    expect(workflow('extended.yml')).not.toMatch(/^ {2}(merge_group|pull_request):/m);
  });

  it('lets only the publish job of release-gate write contents', () => {
    const text = workflow('release-gate.yml');
    expect(text.match(/^\s+contents: write/gm)).toHaveLength(1);
    const publish = text.split(/^ {2}publish:\s*$/m)[1] ?? '';
    expect(publish).toMatch(/contents: write/);
  });

  it('runs zizmor on every PR with hashed requirements and no path filter', () => {
    const text = workflow('zizmor.yml');
    expect(text).toMatch(/--require-hashes/);
    expect(pullRequestBlock(text)).not.toMatch(/paths/);
  });
});

it.each([
  ['ci.yml', 'accettazione-json-'],
  ['extended.yml', 'ledger-linux-node-'],
  ['extended.yml', 'ledger-macos'],
  ['extended.yml', 'e2e-preflight-report'],
])('%s replaces the previous %s artifact when a job is rerun', (file, artifact) => {
  const step = workflow(file)
    .split(/^ {6}- /m)
    .find((steps) => steps.includes(`name: ${artifact}`));
  expect(step).toMatch(/overwrite:\s*true/);
});
