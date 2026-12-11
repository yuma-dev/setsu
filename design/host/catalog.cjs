'use strict';
// the pages and the frames every page starts with. settings sections are read from the app's own
// nav.ts so a new section shows up without touching the studio

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');

const PAGES = [
  { id: 'library', title: 'Library' },
  { id: 'player', title: 'Player' },
  { id: 'settings', title: 'Settings' },
  { id: 'feed', title: 'Feed and profiles' },
  { id: 'playtime', title: 'Playtime' },
  { id: 'recap', title: 'Recap' },
  { id: 'onboarding', title: 'Onboarding' },
  { id: 'mockups', title: 'Mockups', later: 'old mockups get imported in milestone 5' },
  { id: 'promos', title: 'Promos', later: 'the timeline comes in milestone 6' },
  { id: 'release-notes', title: 'Release notes', later: 'milestone 5' },
];

// the pill mounts once the eligibility check is back, a few seconds into boot
const RECAP = "for (let i = 0; i < 100 && !document.querySelector('.rail-recap'); i++) await new Promise((r) => setTimeout(r, 100)); document.querySelector('.rail-recap')?.click()";

function settingsSections() {
  const src = fs.readFileSync(path.join(REPO, 'src', 'renderer', 'settings', 'nav.ts'), 'utf8');
  const out = [];
  for (const m of src.matchAll(/\{\s*id:\s*"([a-z-]+)",\s*label:\s*"([^"]+)"/g)) out.push({ id: m[1], label: m[2] });
  return out;
}

const W = 1600;
const H = 900;

function defaultFrames() {
  const frames = [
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

// frames without a saved spot go in rows of four
function layout(frames) {
  const GAP = 160;
  const byPage = new Map();
  for (const f of frames) {
    const list = byPage.get(f.page) || [];
    list.push(f);
    byPage.set(f.page, list);
  }
  const hits = (a, b) => a.x < b.x + b.w + GAP / 2 && a.x + a.w + GAP / 2 > b.x && a.y < b.y + b.h + GAP / 2 && a.y + a.h + GAP / 2 > b.y;
  for (const list of byPage.values()) {
    // the default grid slot of every frame, so a frame without a saved spot lands where it always did
    const slots = new Map();
    let x = 0;
    let y = 0;
    let rowH = 0;
    list.forEach((f, i) => {
      if (i > 0 && i % 4 === 0) {
        x = 0;
        y += rowH + GAP;
        rowH = 0;
      }
      slots.set(f, { x, y });
      x += f.w + GAP;
      rowH = Math.max(rowH, f.h);
    });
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

module.exports = { PAGES, defaultFrames, layout, settingsSections };
