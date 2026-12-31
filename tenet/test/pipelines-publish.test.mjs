import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {kindsOf} from '../src/pipelines/classify.mjs';

const step = more => ({uses: null, task: null, inputs: {}, run: null, ...more});
const deploys = more => kindsOf(step(more)).some(k => k.kind === 'deploy');

test('publishing a release, an image or a package is a deploy', () => {
  for (const run of ['gh release create v1 dist/*', 'gh release upload v1 a.tar.gz', 'docker push ghcr.io/o/a:1',
    'docker compose push', 'docker buildx build --push -t o/a .', 'npm publish', 'pnpm publish', 'yarn npm publish',
    'cargo publish', 'twine upload dist/*', 'python -m twine upload dist/*', 'uv publish', 'poetry publish', 'helm push c.tgz oci://r'])
    assert.ok(deploys({run}), run);
  for (const uses of ['softprops/action-gh-release@v2', 'ncipollo/release-action@v1', 'pypa/gh-action-pypi-publish@release/v1',
    'JS-DevTools/npm-publish@v3']) assert.ok(deploys({uses}), uses);
  for (const [task, inputs] of [['Docker@2', {command: 'push'}], ['Docker@2', {}], ['Npm@1', {command: 'publish'}], ['GitHubRelease@1', {}]])
    assert.ok(deploys({task, inputs}), `${task} ${inputs.command}`);
});

test('an image built and pushed by the action is a deploy, also under a condition', () => {
  const uses = 'docker/build-push-action@v6';
  for (const push of [true, 'true', "${{ github.event_name != 'pull_request' }}"]) assert.ok(deploys({uses, inputs: {push}}), String(push));
  for (const inputs of [{}, {push: false}, {push: 'false'}]) assert.ok(!deploys({uses, inputs}), JSON.stringify(inputs));
});

test('what only looks, builds or names is not a deploy', () => {
  for (const run of ['gh release view v1', 'gh release download v1', 'docker build -t a .', 'npm publish --dry-run',
    'npm run publish', 'cargo package', 'twine check dist/*', 'docker pull a'])
    assert.ok(!deploys({run}), run);
});
