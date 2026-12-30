import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {approvedDesign, readSide} from '../src/approved.mjs';
import {BLOCK, DESIGN, design} from './changes-fixture.mjs';

process.env.TENET_CACHE = mkdtempSync(join(tmpdir(), 'cache-'));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
  '-c', 'init.defaultBranch=main', '-c', 'tag.gpgSign=false', '-c', 'commit.gpgSign=false', ...args], {cwd, encoding: 'utf8'}).trim();
const put = (dir, files) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), {recursive: true});
    writeFileSync(join(dir, name), text);
  }
};

/** A board's repository with one tagged approval. */
function board(files = {'shop/design.tenet.yaml': DESIGN, 'shop/blocks/shop.yaml': BLOCK}) {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  git(dir, 'init', '-q');
  const approve = more => {
    put(dir, more);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'approve', '--allow-empty');
    git(dir, 'tag', '-f', '-a', '-m', 'v', 'v1');
  };
  approve(files);
  return {dir, approve};
}
const naming = (source, {version = 'v1', path = 'shop/design.tenet.yaml'} = {}) => design(text =>
  `${text}approved: {source: ${JSON.stringify(source)}${version ? `, version: ${version}` : ''}, design: ${path}}\n`);

test('fetches the tagged design and pins it', async () => {
  const file = naming(board().dir);
  const found = await approvedDesign(file);
  assert.match(readFileSync(found.path, 'utf8'), /Zoned shop/);
  assert.match(found.commit, /^[0-9a-f]{40}$/);
  assert.ok(readFileSync(join(dirname(file), 'tenet.lock'), 'utf8').includes(found.commit));
});

test('a design that names no approval has none', async () => {
  assert.equal(await approvedDesign(design()), null);
});

test('a moved tag is an error, and --locked without a pin is one', async () => {
  const repo = board();
  const file = naming(repo.dir);
  await assert.rejects(approvedDesign(file, {locked: true}), /no pin/);
  await approvedDesign(file);
  process.env.TENET_CACHE = mkdtempSync(join(tmpdir(), 'cache-'));
  repo.approve({'shop/design.tenet.yaml': `${DESIGN}# again\n`});
  await assert.rejects(approvedDesign(file), /has moved/);
});

test('a missing design, or a path leading outside the repository, is refused', async () => {
  const repo = board();
  await assert.rejects(approvedDesign(naming(repo.dir, {path: 'shop/none.tenet.yaml'})), /no design/);
  for (const path of ['../design.tenet.yaml', '/etc/hostname'])
    await assert.rejects(approvedDesign(naming(repo.dir, {path})), /inside/);
});

test('a folder source is read as it is and says it is not pinned', async () => {
  const file = naming('../x', {version: null});
  cpSync(board().dir, join(dirname(file), '..', 'x'), {recursive: true, filter: from => !from.endsWith('.git')});
  const found = await approvedDesign(file);
  assert.equal(found.commit, null);
  assert.match(found.warning, /not pinned/);
});

test('an approved block or pattern path leading outside its repository is refused', async () => {
  for (const [from, to] of [['source: ./blocks', 'source: ../../elsewhere'], ['title: Zoned shop', 'title: Zoned shop\npattern: ../../p.json']]) {
    const repo = board({'shop/design.tenet.yaml': DESIGN.replace(from, to), 'shop/blocks/shop.yaml': BLOCK});
    const found = await approvedDesign(naming(repo.dir));
    await assert.rejects(readSide(found.path, {locked: true, within: found.within}), /outside the approved/);
  }
});

test('an approval with blocks from Git needs its own tenet.lock, and nothing is written into it', async () => {
  const blocks = board({'shop.yaml': BLOCK});
  const source = `blocks: {source: ${JSON.stringify(pathToFileURL(blocks.dir).href)}, version: v1}`;
  const text = DESIGN.replace('blocks: {source: ./blocks}', source);
  const bare = board({'shop/design.tenet.yaml': text});
  const without = await approvedDesign(naming(bare.dir));
  await assert.rejects(readSide(without.path, {locked: true, within: without.within}), /no pin/);

  const commit = git(blocks.dir, 'rev-parse', 'HEAD');
  const lock = `{"standards": [{"source": ${JSON.stringify(pathToFileURL(blocks.dir).href)}, "version": "v1", "commit": "${commit}"}]}`;
  const repo = board({'shop/design.tenet.yaml': text, 'shop/tenet.lock': lock});
  process.env.TENET_CACHE = mkdtempSync(join(tmpdir(), 'cache-'));
  const found = await approvedDesign(naming(repo.dir));
  const side = await readSide(found.path, {locked: true, within: found.within});
  assert.ok(side.arch.nodes.some(n => n['unique-id'] === 'shop-prod.api'));
  assert.equal(git(found.within, 'status', '--porcelain', '--ignored'), '');
  assert.ok(existsSync(found.path));
});
