import {resolve} from 'node:path';
import {checkDeployment} from './check.mjs';
import {run} from './pipeline.mjs';
import {onlyEnvironment} from './zones.mjs';

/**
 * Check a design, then report how one deployment file differs from it.
 * `compose` and `kubernetes` are relative to `repo`, as `compose` is for `check`.
 */
export function compare(file, {compose, tfshow, kubernetes, repo = '.', 'tf-dir': tfDir, environment, ...options}) {
  const deployment = kubernetes ? {kind: 'kubernetes', path: resolve(repo, kubernetes)} : compose ? {kind: 'compose', path: resolve(repo, compose)} : {kind: 'terraform', path: resolve(tfshow), tfDir: tfDir && resolve(tfDir)};
  // With `environment`, only its parts are compared; the design itself is still checked whole.
  return run(file, {...options, extra: arch => checkDeployment(environment === undefined ? arch : onlyEnvironment(arch, environment), deployment),
    passed: 'No errors against the deployment', subtitle: 'Compared with what is deployed'});
}
