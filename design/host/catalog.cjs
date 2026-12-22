'use strict';
// the pages and the frames every page starts with. settings sections are read from the app's own
// nav.ts so a new section shows up without touching the studio

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');

const mixViews = [
  ['Builder', 'Build a microphone', 'Choose a body, grille, mount and finish'],
  ['Library', 'Gaming and streaming mics', 'Six sourced desk and broadcast designs', 0],
  ['Library', 'Studio and handheld mics', 'Six sourced condenser and dynamic designs', 1],
  ['Library', 'Generic microphones', 'Six original fallback designs by silhouette', 2],
  ['Current', 'Original mixer', 'Original six hardware icons'],
  ['Product', 'Product lighting', 'Generated product illustrations'],
  ['Sourced', 'Product vs sourced models', 'Three generated references alongside credited CC BY models'],
  ['Blender', 'Blender product lighting', 'Local Cycles renders with woven grilles and studio lighting'],
  ['Clay', 'Soft clay', 'Rounded Blender models'],
  ['Facet', 'Faceted metal', 'Low-poly Blender models'],
  ['Outline', 'Outline', 'Single-weight vector symbols'],
].map(([style, label, blurb, bank]) => ({
  id: 'mix-' + style.toLowerCase() + (bank == null ? '' : '-' + bank), group: 'Setsu Mix', label, blurb,
  view: { route: 'mix', run: `window.mixStudy.studio.show('${style}'${bank == null ? '' : ', '+bank})` },
}));

const PAGES = [
  { id: 'mix', title: 'Setsu Mix' },
  { id: 'library', title: 'Library' },
  { id: 'player', title: 'Player' },
  { id: 'settings', title: 'Settings' },
  { id: 'feed', title: 'Feed and profiles' },
  { id: 'playtime', title: 'Playtime' },
  { id: 'recap', title: 'Recap' },
  { id: 'onboarding', title: 'Onboarding' },
  { id: 'mockups', title: 'Mockups', later: 'list mockup folders in design/local/sources.json, see the readme' },
  { id: 'promos', title: 'Promos', later: 'list render folders in design/local/sources.json, see the readme' },
  { id: 'brand', title: 'Brand', later: 'list logo, presence art and badge folders in design/local/sources.json' },
  { id: 'release-notes', title: 'Release notes', later: 'add the setsu-messages clone to design/local/sources.json with notes: true' },
];

// the pill mounts once the eligibility check is back, a few seconds into boot
const RECAP = "for (let i = 0; i < 100 && !document.querySelector('.rail-recap'); i++) await new Promise((r) => setTimeout(r, 100)); document.querySelector('.rail-recap')?.click()";

function settingsSections() {
  const src = fs.readFileSync(path.join(REPO, 'src', 'renderer', 'settings', 'nav.ts'), 'utf8');
  // NAV_GROUPS: a group's label sits right before its items
  const groups = [...src.matchAll(/label:\s*"([^"]+)",\s*items:/g)].map((m) => ({ at: m.index, label: m[1] }));
  const out = [];
  for (const m of src.matchAll(/\{\s*id:\s*"([a-z-]+)",\s*label:\s*"([^"]+)"(?:[^}]*?blurb:\s*"([^"]*)")?/g)) {
    const group = groups.filter((g) => g.at < m.index).pop();
    out.push({ id: m[1], label: m[2], blurb: m[3] || '', group: group ? group.label : 'Developer' });
  }
  return out;
}

// every screen a frame can show, for the view picker. a frame's view matches an entry when route,
// section, clip and run are the same
function views() {
  const out = [
    ...mixViews,
    { id: 'library', group: 'Library', label: 'Library', blurb: 'The clip grid', view: { route: 'library' } },
    { id: 'player', group: 'Library', label: 'Player, newest clip', blurb: 'The player open on the newest clip', view: { route: 'library', clip: 0 } },
    { id: 'player-oldest', group: 'Library', label: 'Player, oldest clip', blurb: 'An old clip, older sidecars', view: { route: 'library', clip: -1 } },
    { id: 'feed', group: 'Social', label: 'Feed', blurb: 'Clips from people you follow', view: { route: 'feed' } },
    { id: 'playtime', group: 'Playtime', label: 'Playtime', blurb: 'Hours per game and who you played with', view: { route: 'playtime' } },
    { id: 'recap', group: 'Overlays', label: 'Year recap', blurb: 'Opened from the rail pill', view: { route: 'library', run: RECAP } },
    { id: 'onboarding-wizard', group: 'Overlays', label: 'First run wizard', blurb: 'OnboardingGate', view: { route: 'library', run: '__showOnboarding()' } },
    { id: 'onboarding-rebrand', group: 'Overlays', label: 'Rebrand intro', blurb: 'RebrandGate', view: { route: 'library', run: '__showRebrand()' } },
    { id: 'onboarding-analysis', group: 'Overlays', label: 'Analysis intro', blurb: 'AnalysisIntro', view: { route: 'library', run: '__showAnalysisIntro()' } },
  ];
  for (const sct of settingsSections()) out.push({ id: `settings-${sct.id}`, group: `Settings, ${sct.group}`, label: sct.label, blurb: sct.blurb, view: { route: 'settings', section: sct.id } });
  return out;
}

// states a frame can be put in once its view is up, combined freely. input steps are real input
// events (sendInputEvent), so :hover and the app's own handlers act as with a mouse. a plain click on
// a card opens the player, selection is ctrl and shift click like in the app
const CARD = '.clip-item';
const STATES = [
  { id: 'mix-icons', group: 'Setsu Mix', label: 'Microphone picker', routes: ['mix'], steps: [{ click: '.sm-art' }] },
  { id: 'mix-routing', group: 'Setsu Mix', label: 'Routing', routes: ['mix'], steps: [{ click: '.sm-tabs button:last-child' }] },
  { id: 'hover-clip', group: 'Interaction', label: 'Hovering a clip', routes: ['library'], steps: [{ hover: `${CARD} .clip-item-media-container` }, { wait: 500 }] },
  { id: 'clip-selected', group: 'Interaction', label: 'A clip selected', routes: ['library'], steps: [{ click: CARD, mods: ['control'] }, { move: 'away' }] },
  { id: 'clips-selected', group: 'Interaction', label: 'Three clips selected', routes: ['library'], steps: [{ click: CARD, mods: ['control'] }, { click: CARD, index: 2, mods: ['shift'] }, { move: 'away' }] },
  { id: 'context-menu', group: 'Interaction', label: 'Context menu', routes: ['library'], steps: [{ rightClick: CARD }, { wait: 250 }] },
  { id: 'renaming', group: 'Interaction', label: 'Renaming a clip', routes: ['library'], steps: [{ click: CARD, mods: ['control'] }, { key: 'F2' }, { wait: 200 }] },
  { id: 'user-card', group: 'Interaction', label: 'Player card on hover', routes: ['library'], steps: [{ hover: `${CARD} .clip-participants .user-popover-anchor` }, { wait: 700 }] },
  { id: 'searching', group: 'Interaction', label: 'Searching', routes: ['library'], steps: [{ click: 'input.r-search-input' }, { type: 'league' }, { wait: 500 }] },
  { id: 'no-results', group: 'Interaction', label: 'Search, no results', routes: ['library'], steps: [{ click: 'input.r-search-input' }, { type: 'zqxvj' }, { wait: 500 }] },
  { id: 'update-available', group: 'App', label: 'Update available', steps: [{ send: ['show-update-notification', { latestVersion: '99.0.0', changelog: '' }] }] },
  { id: 'update-downloading', group: 'App', label: 'Update downloading', steps: [{ send: ['show-update-notification', { latestVersion: '99.0.0', changelog: '' }] }, { send: ['download-progress', 46] }] },
  { id: 'update-error', group: 'App', label: 'Update failed', steps: [{ send: ['show-update-notification', { latestVersion: '99.0.0', changelog: '' }] }, { send: ['update-download-error', { message: 'network error', manualUpdateUrl: 'https://github.com' }] }] },
  { id: 'analysis-running', group: 'App', label: 'Analysis running', steps: [{ send: ['analysis-progress', { running: true, paused: false, pending: 140, total: 320, done: 180, etaSeconds: 95 }] }] },
  // vite serves the source, so a dynamic import gets the module instance the app already runs
  { id: 'export-running', group: 'App', label: 'Export at 42%', steps: [{ eval: "const m = await import('/player/exportToast.ts'); m.showExportProgress(42, 100, false);" }] },
  { id: 'export-view', group: 'App', label: 'Export view, 9:16', routes: ['library'], steps: [{ eval: "const l = window.legacyState.currentClipList; await window.legacyPlayer.openClip(l[0].originalName, l[0].customName);" }, { wait: 2500 }, { click: '#export-button' }, { wait: 500 }, { click: '.ex-rbar button:nth-child(2)' }, { wait: 800 }] },
];

// what a scenario starts from. a change restarts its backend
const TRAITS = {
  library: { label: 'Library', options: [{ id: 'real', label: 'Real' }, { id: 'few', label: 'Six newest' }, { id: 'empty', label: 'Empty' }] },
  account: { label: 'Account', options: [{ id: 'in', label: 'Signed in' }, { id: 'out', label: 'Signed out' }] },
  network: { label: 'Network', options: [{ id: 'online', label: 'Online' }, { id: 'offline', label: 'Offline' }] },
};

// main/experiments.js has no electron in it, plain node can read the registry
function experiments() {
  try {
    const mod = require(path.join(REPO, 'main', 'experiments.js'));
    const list = mod.REGISTRY || (typeof mod.list === 'function' ? mod.list() : []);
    return list.map((e) => ({ id: e.id, title: e.title, stage: e.stage }));
  } catch (_) {
    return [];
  }
}

const W = 1600;
const H = 900;

function defaultFrames() {
  const frames = [
    ...mixViews.map(({id,label,view}) => ({ id, page: 'mix', title: label, view, w: 1536, h: 800 })),
    { id: 'library', page: 'library', title: 'Library', view: { route: 'library' }, w: W, h: H },
    { id: 'library-laptop', page: 'library', title: 'Library, laptop', view: { route: 'library' }, w: 1280, h: 760 },
    { id: 'library-min', page: 'library', title: 'Library, smallest window', view: { route: 'library' }, w: 960, h: 600 },
    { id: 'player', page: 'player', title: 'Player, newest clip', view: { route: 'library', clip: 0 }, w: W, h: H },
    { id: 'player-laptop', page: 'player', title: 'Player, laptop', view: { route: 'library', clip: 0 }, w: 1280, h: 760 },
    { id: 'feed', page: 'feed', title: 'Feed', view: { route: 'feed' }, w: W, h: H },
    { id: 'playtime', page: 'playtime', title: 'Playtime', view: { route: 'playtime' }, w: W, h: H },
    // the app's own dev hooks (OnboardingGate, RebrandGate, AnalysisIntro) and the rail's recap pill
    { id: 'onboarding-wizard', page: 'onboarding', title: 'First run wizard', view: { route: 'library', run: '__showOnboarding()' }, w: W, h: H },
    { id: 'onboarding-rebrand', page: 'onboarding', title: 'Rebrand intro', view: { route: 'library', run: '__showRebrand()' }, w: W, h: H },
    { id: 'onboarding-analysis', page: 'onboarding', title: 'Analysis intro', view: { route: 'library', run: '__showAnalysisIntro()' }, w: W, h: H },
    { id: 'recap', page: 'recap', title: 'Recap', view: { route: 'library', run: RECAP }, w: W, h: H },
  ];
  for (const s of settingsSections()) {
    frames.push({ id: `settings-${s.id}`, page: 'settings', title: `Settings, ${s.label}`, view: { route: 'settings', section: s.id }, w: 1400, h: 900 });
  }
  return frames.map((f) => ({ scenario: 'live', ...f }));
}

// the room a source box and a group box take round their frames, in world px. ui/Boxes.tsx and
// FrameView's caption use the same numbers, so laid out boxes never overlap. head is the title, its
// note and the frame labels, sized so all of it reads at about 12% zoom
const BOX = { group: { pad: 56, head: 480 }, source: { pad: 72, head: 560 }, caption: 300, between: { groups: 200, sources: 520 } };
const GAP = 160;

// boxes in sources.json order (newest piece first), side by side while they fit in ROW_W. inside
// a box its groups flow the same way, each group one row of alternatives (six tall frames or four
// wide ones before it wraps). app frames come first in plain rows of four
const ROW_W = 8000;
function arrange(list) {
  const spots = new Map();
  // the frames from `from` on that share key's value with the first
  const run = (all, from, key) => {
    let to = from;
    while (to < all.length && key(all[to]) === key(all[from])) to++;
    return all.slice(from, to);
  };
  const groupOf = (x) => (x.group ? x.group.key : '');
  // rows of frames from (x0, y), into out: the y under the last row and the right edge
  const rows = (items, x0, y, out, per) => {
    per = per || (items.every((f) => f.h > f.w) ? 6 : 4);
    let x = x0;
    let rowH = 0;
    let right = x0;
    items.forEach((f, k) => {
      if (k > 0 && k % per === 0) {
        x = x0;
        y += rowH + GAP;
        rowH = 0;
      }
      out.set(f, { x, y });
      x += f.w + GAP;
      right = Math.max(right, x - GAP);
      rowH = Math.max(rowH, f.h + (f.caption ? BOX.caption : 0));
    });
    return { bottom: y + rowH, right };
  };
  // a group's box from 0, 0: its spots and size
  const groupBlock = (items) => {
    const out = new Map();
    const r = rows(items, BOX.group.pad, BOX.group.pad + BOX.group.head, out);
    return { out, w: r.right + BOX.group.pad, h: r.bottom + BOX.group.pad };
  };
  // one source's box from 0, 0
  const block = (src) => {
    const out = new Map();
    const x0 = BOX.source.pad;
    let x = x0;
    let y = BOX.source.pad + BOX.source.head;
    let rowH = 0;
    let right = x0;
    let j = 0;
    while (j < src.length) {
      const grp = run(src, j, groupOf);
      j += grp.length;
      if (!src[j - grp.length].group) {
        if (x > x0) y += rowH + BOX.between.groups;
        const r = rows(grp, x0, y, out);
        right = Math.max(right, r.right);
        y = r.bottom + BOX.between.groups;
        x = x0;
        rowH = 0;
        continue;
      }
      const b = groupBlock(grp);
      if (x > x0 && x + b.w > ROW_W) {
        y += rowH + BOX.between.groups;
        x = x0;
        rowH = 0;
      }
      for (const [f, at] of b.out) out.set(f, { x: x + at.x, y: y + at.y });
      right = Math.max(right, x + b.w);
      x += b.w + BOX.between.groups;
      rowH = Math.max(rowH, b.h);
    }
    const bottom = x > x0 ? y + rowH : y - BOX.between.groups;
    return { out, h: bottom + BOX.source.pad, w: right + BOX.source.pad };
  };

  let y = 0;
  let i = 0;
  // app frames first: rows of four, frames from another release note feed start a row of their own
  while (i < list.length && !list[i].box) {
    const part = run(list, i, (x) => (x.box ? '\u0000box' : x.note ? 'notes' : ''));
    y = rows(part, 0, y, spots, 4).bottom + GAP;
    i += part.length;
  }
  if (i > 0 && i < list.length) y += BOX.between.sources - GAP;
  let x = 0;
  let rowH = 0;
  while (i < list.length) {
    if (!list[i].box) {
      spots.set(list[i], { x: 0, y: y + rowH + (x > 0 ? BOX.between.sources : 0) });
      y += rowH + (x > 0 ? BOX.between.sources : 0) + list[i].h + BOX.between.sources;
      x = 0;
      rowH = 0;
      i++;
      continue;
    }
    const src = run(list, i, (f) => (f.box ? f.box.key : ''));
    const b = block(src);
    if (x > 0 && x + b.w > ROW_W) {
      y += rowH + BOX.between.sources;
      x = 0;
      rowH = 0;
    }
    for (const [f, at] of b.out) spots.set(f, { x: x + at.x, y: y + at.y });
    x += b.w + BOX.between.sources;
    rowH = Math.max(rowH, b.h);
    i += src.length;
  }
  return spots;
}

// frames without a saved spot go where arrange puts them
function layout(frames) {
  const byPage = new Map();
  for (const f of frames) {
    const list = byPage.get(f.page) || [];
    list.push(f);
    byPage.set(f.page, list);
  }
  const hits = (a, b) => a.x < b.x + b.w + GAP / 2 && a.x + a.w + GAP / 2 > b.x && a.y < b.y + b.h + GAP / 2 && a.y + a.h + GAP / 2 > b.y;
  for (const list of byPage.values()) {
    const slots = arrange(list);
    const placed = list.filter((f) => typeof f.x === 'number' && typeof f.y === 'number');
    for (const f of list) {
      if (placed.includes(f)) continue;
      const slot = { ...slots.get(f), w: f.w, h: f.h };
      // a moved frame may sit on this slot; then below everything instead of on top of it
      if (placed.some((o) => hits(slot, o))) {
        slot.x = 0;
        slot.y = Math.max(...placed.map((o) => o.y + o.h)) + GAP;
      }
      f.x = slot.x;
      f.y = slot.y;
      placed.push(f);
    }
  }
  return frames;
}

module.exports = { PAGES, BOX, defaultFrames, layout, arrange, settingsSections, views, STATES, TRAITS, experiments };
