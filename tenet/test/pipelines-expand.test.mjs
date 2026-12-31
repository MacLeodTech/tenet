import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readPipelines} from '../src/pipelines/read.mjs';
import {judge} from '../src/pipelines/judge.mjs';
import {repo} from './pipelines-repo.mjs';

const WF = '.github/workflows/ci.yml';
const rule = kind => ({pipeline: kind, before: 'production', level: 'error'});
/** The answer for one rule where `run` comes before a deploy. */
function answer(run, files = {}, kind = 'dependency-scan', step = '') {
  const found = readPipelines(repo({[WF]: `on: push\njobs:\n  ship:\n    environment: production\n    steps:\n` +
    `      - run: ${run}\n${step}      - run: kubectl apply -f k\n`, ...files}));
  return judge(found.pipelines, [rule(kind)], found.unread).rows[0].answer;
}

test('a make target is judged by its recipe, prerequisites and variables', () => {
  const Makefile = 'GO ?= go\nSCAN := govulncheck\nvuln: deps\n\t@$(SCAN) ./...\ndeps:\n\t$(GO) mod download\nall:\n\t$(MAKE) vuln\n';
  for (const run of ['make vuln', 'make all']) assert.equal(answer(run, {Makefile}), 'met', run);
  assert.equal(answer('make -C tools vuln', {'tools/Makefile': Makefile}), 'met');
  assert.equal(answer('make vuln'), 'not met', 'no Makefile');
});

test('a recipe line that may fail is not met', () => {
  assert.equal(answer('make vuln', {Makefile: 'vuln:\n\t-govulncheck ./...\n'}), 'not met');
  assert.equal(answer('make vuln', {Makefile: 'vuln:\n\tgovulncheck ./... || true\n'}), 'not met');
});

test('the name of a target still counts for what its recipe does not show', () => {
  assert.equal(answer('make test', {Makefile: 'test:\n\ttox\n'}, 'tests'), 'met');
  assert.equal(answer('make test', {Makefile: 'test:\n\t-go test ./...\n'}, 'tests'), 'not met');
});

test('a shell script is judged by what is in it', () => {
  const failing = {'scripts/vuln.sh': '#!/bin/sh\ngovulncheck ./...\necho done\n'};
  const strict = {'scripts/vuln.sh': '#!/usr/bin/env bash\nset -euo pipefail\ngovulncheck ./...\necho done\n'};
  const flagged = {'scripts/vuln.sh': '#!/bin/sh -e\ngovulncheck ./...\necho done\n'};
  for (const run of ['./scripts/vuln.sh', 'bash scripts/vuln.sh', 'sh ./scripts/vuln.sh']) {
    assert.equal(answer(run, strict), 'met', run);
    assert.equal(answer(run, failing), 'not met', run);
  }
  assert.equal(answer('./scripts/vuln.sh', flagged), 'met');
  assert.equal(answer('./scripts/vuln.sh', {'scripts/vuln.sh': '#!/usr/bin/env python3\nimport govulncheck\n'}), 'not met');
});

test('after a change of folder, or in one the files do not name, nothing is followed', () => {
  const files = {Makefile: 'vuln:\n\tgovulncheck ./...\n'};
  assert.equal(answer('cd web && make vuln', files), 'not met');
  assert.equal(answer('make vuln', files, 'dependency-scan', '        working-directory: ${{ matrix.dir }}\n'), 'not met');
  assert.equal(answer('make vuln', files, 'dependency-scan', '        working-directory: web\n'), 'not met');
  assert.equal(answer('make vuln', {'web/Makefile': files.Makefile}, 'dependency-scan', '        working-directory: web\n'), 'met');
});

test('a ring of targets and scripts ends, and nothing outside the repository is read', () => {
  assert.equal(answer('make a', {Makefile: 'a: b\n\t./x.sh\nb: a\n\ttrue\n', 'x.sh': 'make a\n'}), 'not met');
  assert.equal(answer('bash ../../etc/profile', {}), 'not met');
});

test('a command that only checks or prints runs nothing that is in the file', () => {
  const files = {Makefile: 'vuln:\n\tgovulncheck ./...\n', 'x.sh': 'govulncheck ./...\n'};
  assert.equal(answer('bash x.sh', files), 'met');
  for (const run of ['make --dry-run vuln', 'make -n vuln', 'bash -n x.sh', 'sh -xn x.sh']) assert.equal(answer(run, files), 'not met', run);
});
