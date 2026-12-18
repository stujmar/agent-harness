import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const agents = readdirSync(new URL('../../agents/', import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => ({
    name: entry.name,
    settings: JSON.parse(readFileSync(new URL(`../../agents/${entry.name}/settings.json`, import.meta.url))),
  }));

function rgb(hex) {
  return [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255);
}

function luminance(hex) {
  const linear = rgb(hex).map((value) => (
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  ));
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function contrastRatio(foreground, background) {
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

function lab(hex) {
  const linear = rgb(hex).map((value) => (
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  ));
  const x = (linear[0] * 0.4124564 + linear[1] * 0.3575761 + linear[2] * 0.1804375) / 0.95047;
  const y = linear[0] * 0.2126729 + linear[1] * 0.7151522 + linear[2] * 0.072175;
  const z = (linear[0] * 0.0193339 + linear[1] * 0.119192 + linear[2] * 0.9503041) / 1.08883;
  const f = (value) => (value > 0.008856 ? value ** (1 / 3) : 7.787 * value + 16 / 116);
  const [fx, fy, fz] = [x, y, z].map(f);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function colorDistance(a, b) {
  return Math.hypot(...lab(a).map((value, index) => value - lab(b)[index]));
}

test('every agent has contrasting colors and titled panels have icons', () => {
  for (const { name, settings } of agents) {
    const frontend = settings.frontend;
    assert.ok(frontend, `${name} needs frontend color metadata`);

    for (const mode of ['light', 'dark']) {
      const palette = frontend.colors?.[mode];
      assert.ok(palette?.color && palette?.soft, `${name} needs ${mode} color and soft background`);
      assert.ok(
        contrastRatio(palette.color, palette.soft) >= 4.5,
        `${name} ${mode} text contrast is below 4.5:1`,
      );
    }

    if (frontend.title) {
      assert.ok(frontend.icon, `${name} panel needs an icon`);
      const icon = readFileSync(new URL(`../../agents/${name}/${frontend.icon}`, import.meta.url), 'utf8');
      assert.match(icon, /<svg[\s>]/, `${name} icon must be an SVG`);
    }
  }
});

test('agent colors are perceptually separated in both themes', () => {
  for (const mode of ['light', 'dark']) {
    const colors = agents.map(({ name, settings }) => [name, settings.frontend.colors[mode].color]);
    for (let i = 0; i < colors.length; i++) {
      for (let j = i + 1; j < colors.length; j++) {
        const [name, color] = colors[i];
        const [otherName, otherColor] = colors[j];
        assert.ok(
          colorDistance(color, otherColor) >= 25,
          `${name} and ${otherName} ${mode} colors are too similar`,
        );
      }
    }
  }
});
