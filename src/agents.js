// What the chat page knows about each agent, read from agents/<name>/settings.json: the same files
// the harness reads. An agent's "frontend" block gives its chart label, an optional panel title
// and icon (an .svg file next to the settings), and its colours for light and dark mode:
//
//   "frontend": {
//     "label": "Planner",
//     "title": "Let's make a plan.",
//     "icon": "icon.svg",
//     "colors": { "light": { "color": "#8a5cc7", "soft": "#efe7fa" },
//                 "dark":  { "color": "#b99be8", "soft": "#33284a" } }
//   }
//
// Vite reads the files at build time, so edit a settings.json or icon and the page reloads.
const settingsFiles = import.meta.glob('../agents/*/settings.json', { eager: true, import: 'default' });
const iconFiles = import.meta.glob('../agents/*/*.svg', { eager: true, query: '?raw', import: 'default' });

// Each agent's colours are CSS variables, filled in per theme by applyAgentColors().
const cssVar = (name, part) => `--agent-${name}-${part}`;

// name -> { label, title?, icon?, color, soft? }. Only agents with a "frontend" block are here.
// `color` and `soft` are var(...) strings, so they follow light and dark mode.
export const AGENTS = {};
const palettes = [];

for (const [file, settings] of Object.entries(settingsFiles)) {
  const { name, frontend } = settings;
  if (!frontend) continue;

  const folder = file.slice(0, file.lastIndexOf('/') + 1);
  const icon = frontend.icon ? iconFiles[folder + frontend.icon] : undefined;
  if (frontend.icon && !icon) console.warn(`agents/${name}: icon "${frontend.icon}" not found next to settings.json`);

  AGENTS[name] = {
    label: frontend.label ?? name,
    title: frontend.title,
    icon,
    color: `var(${cssVar(name, 'color')})`,
    soft: frontend.colors?.light?.soft ? `var(${cssVar(name, 'soft')})` : undefined,
  };
  palettes.push({ name, colors: frontend.colors ?? {} });
}

function declarations(mode) {
  return palettes
    .map(({ name, colors }) => {
      const c = colors[mode];
      if (!c) return '';
      return `${cssVar(name, 'color')}:${c.color};` + (c.soft ? `${cssVar(name, 'soft')}:${c.soft};` : '');
    })
    .join('');
}

// Adds the agents' colours to the page. The light values apply everywhere; the dark values apply
// when the theme is dark, the same two ways style.scss does it (system preference, or the toggle).
export function applyAgentColors() {
  const dark = declarations('dark');
  const style = document.createElement('style');
  style.textContent =
    `:root{${declarations('light')}}` +
    `@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){${dark}}}` +
    `:root[data-theme="dark"]{${dark}}`;
  document.head.append(style);
}
