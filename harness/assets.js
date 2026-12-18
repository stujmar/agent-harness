import fs from 'node:fs/promises';
import vm from 'node:vm';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { tool } from '@strands-agents/sdk';
import { z } from 'zod';
import { resolveWorkspacePath } from './workspace-tools.js';
import { isTextFile } from './file-types.js';

const MAX_DIMENSION = 2048;
const MAX_BYTES = 5 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const isVisualAsset = (file) => /\.(png|svg)$/i.test(file);

export async function referencedAssets(root, files) {
  const assets = new Set(files.filter(isVisualAsset));
  for (const file of files.filter((name) => /\.(?:[cm]?[jt]sx?|html?|css|json)$/i.test(name))) {
    let text;
    try {
      text = await fs.readFile(await resolveWorkspacePath(root, file), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const match of text.matchAll(/["'`(](\/?(?:\.{1,2}\/)?[A-Za-z0-9_./-]+\.(?:png|svg))["'`)]/gi)) {
      const ref = match[1];
      const relative = !ref.startsWith('/') && (ref.startsWith('.') || /\.(?:html?|css)$/i.test(file));
      assets.add(relative ? path.posix.normalize(path.posix.join(path.posix.dirname(file), ref)) : ref.replace(/^\//, ''));
    }
  }
  return [...assets];
}

function dimensions(width, height) {
  if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= MAX_DIMENSION)) {
    throw new Error(`Image dimensions must be integers from 1 to ${MAX_DIMENSION}.`);
  }
}

function svgDimensions(source) {
  const root = source.match(/<svg\b([^>]*)>/i)?.[1];
  if (!root || /<(?:script|foreignObject)\b|<!DOCTYPE|<!ENTITY|\b(?:href|src)\s*=\s*["'](?!#)|url\(\s*["']?(?!#)/i.test(source)) {
    throw new Error('Use a self-contained SVG without scripts, external resources or foreignObject.');
  }
  const size = (name) => Number(root.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*["'](\\d+)(?:px)?["']`, 'i'))?.[1]);
  const width = size('width');
  const height = size('height');
  dimensions(width, height);
  return { width, height };
}

async function decodeAsset(file, data) {
  if (data.length > MAX_BYTES) throw new Error('Asset must be no larger than 5 MiB.');
  let width;
  let height;
  if (/\.png$/i.test(file)) {
    if (data.length < 45 || !data.subarray(0, 8).equals(PNG_SIGNATURE) ||
        data.toString('ascii', 12, 16) !== 'IHDR' ||
        data.toString('hex', data.length - 12) !== '0000000049454e44ae426082') {
      throw new Error('Not a complete binary PNG. Text, base64 strings and placeholder markers are not PNG images; use render_png.');
    }
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
    dimensions(width, height);
  } else if (/\.svg$/i.test(file)) {
    ({ width, height } = svgDimensions(data.toString('utf8')));
  } else {
    throw new Error('Only PNG and SVG assets can be validated.');
  }
  const image = await loadImage(data);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0, width, height);
  const pixels = ctx.getImageData(0, 0, width, height).data;
  let visiblePixels = 0;
  let varied = false;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3]) visiblePixels++;
    if (!varied && (pixels[i] !== pixels[0] || pixels[i + 1] !== pixels[1] ||
        pixels[i + 2] !== pixels[2] || pixels[i + 3] !== pixels[3])) varied = true;
  }
  if (!visiblePixels) throw new Error('The image is entirely transparent; create a visible asset.');
  return { width, height, visiblePixels, uniform: !varied };
}

export async function validateAsset(root, file) {
  try {
    const abs = await resolveWorkspacePath(root, file);
    const stat = await fs.stat(abs);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Asset must be a regular file no larger than 5 MiB.');
    const data = await fs.readFile(abs);
    return { file, valid: true, bytes: data.length, ...await decodeAsset(file, data) };
  } catch (error) {
    return { file, valid: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function renderPng({ width, height, code }) {
  dimensions(width, height);
  const canvas = createCanvas(width, height);
  // Like run_command, this is local code execution, not a security sandbox.
  vm.runInNewContext(`"use strict";\n${code}`, { ctx: canvas.getContext('2d'), width, height }, { timeout: 1000 });
  dimensions(canvas.width, canvas.height);
  const data = await canvas.encode('png');
  await decodeAsset('render.png', data);
  return data;
}

export async function renderSvg(source) {
  const data = Buffer.from(source, 'utf8');
  await decodeAsset('render.svg', data);
  return data;
}

export function assertTextFile(file) {
  if (!isTextFile(file)) {
    throw new Error('write_file saves text only. Ask designer to create PNGs with render_png or SVGs with write_svg; do not save base64 or prose as binary assets.');
  }
}

export function createAssetTools(getWorkDir, { beforeWrite = () => {}, written = () => {}, inspected = () => {}, failed = () => {} } = {}) {
  const save = async (file, data) => {
    beforeWrite(file);
    const root = getWorkDir();
    const abs = await resolveWorkspacePath(root, file);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await resolveWorkspacePath(root, file);
    await fs.writeFile(abs, data);
    written(file);
    return `Wrote ${file} (${data.length} bytes).`;
  };
  const write = async (file, extension, render) => {
    try {
      if (!file.toLowerCase().endsWith(extension)) throw new Error(`Use a ${extension} file name.`);
      await resolveWorkspacePath(getWorkDir(), file);
      return await save(file, await render());
    } catch (error) {
      failed(file, error);
      return `Could not write ${file}: ${error.message}`;
    }
  };
  return [
    tool({
      name: 'render_png',
      description: 'Render a real binary PNG using a local Canvas 2D context. Supply JavaScript drawing code using ctx, width and height. No imports, DOM, network or file APIs. Draw original visible artwork, not text placeholders.',
      inputSchema: z.object({
        file: z.string().min(1).max(300),
        width: z.number().int().min(1).max(MAX_DIMENSION),
        height: z.number().int().min(1).max(MAX_DIMENSION),
        code: z.string().min(1).max(30_000),
      }),
      callback: ({ file, ...drawing }) => write(file, '.png', () => renderPng(drawing)),
    }),
    tool({
      name: 'write_svg',
      description: 'Save original SVG source code as a validated, self-contained SVG asset. Include explicit integer width and height (1-2048), xmlns and visible drawing elements. No external resources or scripts.',
      inputSchema: z.object({
        file: z.string().min(1).max(300),
        source: z.string().min(1).max(100_000),
      }),
      callback: ({ file, source }) => write(file, '.svg', () => renderSvg(source)),
    }),
    tool({
      name: 'validate_assets',
      description: 'Decode up to 200 actual PNG/SVG files in internal batches of 40, checking binary PNG structure, dimensions and visible pixels. Returns per-file errors, dimensions and uniform-colour warnings. Use before accepting image assets; existence is not validation.',
      inputSchema: z.object({ files: z.array(z.string().min(1).max(300)).min(1).max(200) }),
      callback: async ({ files }) => {
        const results = [];
        for (let start = 0; start < files.length; start += 40) {
          for (const file of files.slice(start, start + 40)) {
            const result = await validateAsset(getWorkDir(), file);
            results.push(result);
            inspected({ tool: 'validate_assets', path: file, valid: result.valid });
            if (!result.valid) failed(file, new Error(result.error));
          }
        }
        return JSON.stringify(results);
      },
    }),
  ];
}
