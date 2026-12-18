import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertTextFile, createAssetTools, referencedAssets, renderPng, validateAsset } from '../assets.js';
import { createWriteBudget } from '../write-budget.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'design-assets-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const written = [];
  const inspections = [];
  const tools = Object.fromEntries(createAssetTools(() => root, {
    written: (file) => written.push(file), inspected: (entry) => inspections.push(entry),
  }).map((entry) => [entry.name, entry]));
  return { root, tools, written, inspections };
}

test('validation discovers referenced assets even when the executor did not rewrite them', async (t) => {
  const { root } = await fixture(t);
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src/game.js'),
    "load.image('tile', 'assets/tile.png'); import icon from './icon.svg'; const remote = 'https://example.com/image.png';");
  await fs.writeFile(path.join(root, 'src/style.css'), 'body { background: url(images/bg.png); mask: url(/images/mask.svg); }');
  assert.deepEqual(await referencedAssets(root, ['src/game.js', 'src/style.css']),
    ['assets/tile.png', 'src/icon.svg', 'src/images/bg.png', 'images/mask.svg']);
  assert.equal((await validateAsset(root, 'assets/tile.png')).valid, false);
});

test('designer renders binary Canvas PNGs and SVG code which QA independently decodes', async (t) => {
  const { root, tools, written, inspections } = await fixture(t);
  assert.match(await tools.render_png.invoke({
    file: 'images/tile.png', width: 32, height: 24,
    code: "ctx.fillStyle = '#0088aa'; ctx.fillRect(0, 0, width, height); ctx.fillStyle = '#ffffff'; ctx.fillRect(4, 4, 8, 8);",
  }), /Wrote/);
  assert.match(await tools.write_svg.invoke({
    file: 'images/tile.svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="#0088aa"/></svg>',
  }), /Wrote/);
  const results = JSON.parse(await tools.validate_assets.invoke({ files: written }));
  assert.equal(results.length, 2);
  assert.ok(results.every((result) => result.valid && result.width === 32 && result.height === 24 && result.visiblePixels === 768));
  assert.equal(results[0].uniform, false);
  assert.deepEqual(inspections.map((entry) => entry.path), written);
  assert.equal((await fs.readFile(path.join(root, written[0]))).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

test('QA rejects prose, base64, truncated images, missing assets and transparent drawings', async (t) => {
  const { root, tools } = await fixture(t);
  const png = await renderPng({ width: 8, height: 8, code: "ctx.fillStyle = 'red'; ctx.fillRect(0, 0, width, height);" });
  for (const [file, content] of [
    ['prose.png', 'This is a placeholder image.'],
    ['base64.png', png.toString('base64')],
    ['truncated.png', png.subarray(0, png.length - 12)],
  ]) {
    await fs.writeFile(path.join(root, file), content);
    const result = await validateAsset(root, file);
    assert.equal(result.valid, false);
    assert.match(result.error, /complete binary PNG/);
  }
  assert.equal((await validateAsset(root, 'missing.png')).valid, false);
  assert.match(await tools.render_png.invoke({ file: 'blank.png', width: 8, height: 8, code: 'ctx.clearRect(0, 0, width, height);' }), /entirely transparent/);
  await assert.rejects(fs.stat(path.join(root, 'blank.png')), { code: 'ENOENT' });
});

test('render tools enforce paths, drawing limits and self-contained SVGs', async (t) => {
  const { root, tools } = await fixture(t);
  const drawing = { width: 8, height: 8, code: "ctx.fillRect(0, 0, width, height);" };
  assert.match(await tools.render_png.invoke({ file: '../escape.png', ...drawing }), /outside the working folder/);
  await fs.symlink(os.tmpdir(), path.join(root, 'external'));
  assert.match(await tools.render_png.invoke({ file: 'external/escape.png', ...drawing }), /outside the working folder/);
  await assert.rejects(renderPng({ ...drawing, width: 4096 }), /dimensions/);
  await assert.rejects(renderPng({ ...drawing, code: 'while (true) {}' }), /timed out/);
  assert.match(await tools.write_svg.invoke({
    file: 'remote.svg',
    source: '<svg width="8" height="8"><image href="https://example.com/image.png"/></svg>',
  }), /self-contained SVG/);
  assert.throws(() => assertTextFile('images/sprite.PNG'), /text only/);
  assert.doesNotThrow(() => assertTextFile('src/map.json'));
});

test('asset validation batches large lists and write budgets stop extra assets', async (t) => {
  const { root, inspections } = await fixture(t);
  const files = Array.from({ length: 45 }, (_, i) => `missing-${i}.svg`);
  const tools = Object.fromEntries(createAssetTools(() => root, {
    inspected: (entry) => inspections.push(entry),
  }).map((entry) => [entry.name, entry]));
  const results = JSON.parse(await tools.validate_assets.invoke({ files }));
  assert.equal(results.length, 45);
  assert.equal(inspections.length, 45);

  const budgeted = Object.fromEntries(createAssetTools(() => root, {
    beforeWrite: createWriteBudget(2),
  }).map((entry) => [entry.name, entry]));
  const drawing = { width: 8, height: 8, code: "ctx.fillStyle = 'blue'; ctx.fillRect(0, 0, width, height);" };
  assert.match(await budgeted.render_png.invoke({ file: 'one.png', ...drawing }), /Wrote one\.png/);
  assert.match(await budgeted.render_png.invoke({ file: 'two.png', ...drawing }), /Wrote two\.png/);
  assert.match(await budgeted.render_png.invoke({ file: 'unplanned.svg.png', ...drawing }), /limit of 2 file writes/);
  await assert.rejects(fs.stat(path.join(root, 'unplanned.svg.png')), { code: 'ENOENT' });
});
