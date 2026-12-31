// The publish job of the release workflow, which otherwise first runs when a release is being made.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parse} from '../../tenet/node_modules/yaml/dist/index.js';
import {ROOT, temp} from './dist.mjs';

const steps = parse(readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')).jobs.publish.steps;

/** What the publish step asks `gh` to do for a tag. */
function published(tag) {
  const bin = temp();
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  chmodSync(join(bin, 'gh'), 0o755);
  const script = steps.find(s => s.run?.includes('gh release create')).run;
  return execFileSync('bash', ['-eo', 'pipefail', '-c', script], {encoding: 'utf8',
    env: {...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: 'o/r'}}).split('\n');
}

test('a pre-release tag is not published as the latest release', {skip: process.platform === 'win32'}, () => {
  assert.ok(published('v0.2.0-rc.1').includes('--prerelease'));
  assert.ok(!published('v0.2.0').includes('--prerelease'));
  assert.ok(published('v0.2.0').includes('v0.2.0'));
});

test('everything a person runs is attested', () => {
  const subjects = steps.find(s => s.uses?.startsWith('actions/attest-build-provenance@')).with['subject-path'].split(/\s+/).filter(Boolean);
  assert.deepEqual(subjects.sort(), ['dist/install.ps1', 'dist/install.sh', 'dist/tenet.tar.gz']);
});

// RUNNER can name the owner's own machines, which a stranger's code must never reach.
test('a pull request from a fork never runs on the runners the repository names', () => {
  for (const file of ['test.yml', 'release.yml']) {
    const jobs = parse(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')).jobs;
    for (const [name, job] of Object.entries(jobs))
      if (String(job['runs-on']).includes('vars.'))
        assert.match(job['runs-on'], /^\$\{\{ fromJSON\(github\.event\.pull_request\.head\.repo\.fork && '"ubuntu-latest"' \|\| /, `${file} ${name}`);
  }
});
