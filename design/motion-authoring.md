# Writing motion the studio can edit

For agents building html compositions (promos, hooks, release note clips) that someone will then tweak in the studio's motion editor. The editor rewrites the exact call or attribute a drag came from, so how the code is written decides how much of it can be edited by hand. Hyperframes rules still apply on top of this.

## One timeline

- one paused gsap timeline per composition, registered as `window.__timelines["<composition id>"] = tl`. the editor drives it, it never plays by itself
- no `setTimeout`, `requestAnimationFrame` loops or `Math.random()` for anything that shows. the editor and the renderer seek to any frame and expect the same picture every time
- nested pieces go in their own file with `data-composition-src` and their own timeline, not as a second timeline in the same script

## One tween per line, absolute times

```js
// intro: logo pops in, then the title
tl.fromTo("#logo", { scale: 0.6, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.35, ease: "back.out(2)" }, 0.2);
tl.fromTo("#title", { y: 40, opacity: 0 }, { y: 0, opacity: 1, duration: 0.5, ease: "power3.out" }, 0.45);

// reveal: the clip grid slides up on the drop
tl.to("#grid", { y: -120, duration: 0.6, ease: "power2.inOut" }, 2.1);
```

- one call per statement, at the top level of the script. a call inside a loop or helper still edits, but a change moves every tween that line makes
- positions are plain seconds (`2.1`). `"<"`, `"+=0.2"` and labels work, but a drag then has to rewrite the call and new tweens can only go after the last call
- a named time is fine as a const at the top (`const DROP = 2.1`) and reused as `DROP` or `DROP + 0.2`. the editor keeps the expression and adds an offset
- vars written inline in the call. a shared `const pop = {...}` works, but an edit turns that call into `{ ...pop, duration: 0.4 }`
- `fromTo` for entrances, so both ends are values in the code. `to` starts from whatever was there, its first keyframe can't be edited
- `set` for jumps (show, hide, swap), not a zero length `to`

## Sections

The comment that opens a paragraph names it in the timeline. `// intro: logo pops in` shows as the section "intro" with the rest as its description. Keep each beat of the piece in its own paragraph with a blank line between, and keep tweens of one beat together.

## Names

- every element that moves gets an `id`. `#title` is a better row than `.wrap > div:nth-child(3)`
- `data-name` gives anything a readable name in the editor: `<div id="cta" data-name="call to action">`. without it the editor uses the words a text element shows, else the id, else the alt text or file name
- one target per tween where you can. a class that hits ten elements is one row with `+9`

## Clips and sound

```html
<audio id="sfx03" src="assets/sfx/whoosh.wav" data-name="whoosh" data-start="2.05" data-duration="0.6" data-track-index="21" data-volume="0.7"></audio>
<audio id="music" src="assets/music/bed.mp3" data-name="music bed" data-start="0" data-duration="12" data-media-start="4.2" data-track-index="20" data-volume="0.35"></audio>
```

- every sound is its own `<audio>` with an id, a `data-name` and the clip attributes, one per line, together near the composition root. the editor moves, trims, slips, stretches (`data-playback-rate`), replaces and deletes these lines
- sound files go in `assets/sfx` and `assets/music` of the piece: the nearest folder up from the page that has `assets/`, so a nested composition in `compositions/` uses `../assets/sfx/...`. the editor copies library sounds there when you pick one
- a sound downloaded from the internet gets an entry in that same `assets/credits.json`, keyed by its path from the folder holding `assets/` (`assets/sfx/x.mp3`): `{ "title", "author", "license", "url", "source" }`. only CC0 or CC BY, promos are commercial use
- put a sound so its hit lands on the frame it belongs to, not its file start. a whoosh into a cut starts before the cut
- volume as `data-volume`, fades as a volume lane on the element: `data-automation` with `{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":1},...]}]}` (quotes as `&quot;`), t in seconds from the clip's data-start, v times data-volume, held before the first point and after the last, straight lines between (a point's `curve` bends the segment after it). the studio and the render both play it, the editor draws it on the clip and the clip panel can remove it. replacing a sound drops its fade
- no `tl.fromTo("#music", { volume })` tweens for fades: the hyperframes render ignores them in nested compositions (0.10.37), and they show as a separate animation row instead of on the clip. when an element has both, the lane wins, in the studio too
- scenes that come and go use `data-start` and `data-duration` on their container rather than opacity tweens at both ends
- variants of the sound for one picture: each sound design is its own composition holding only `<audio>` lines with their lanes, mounted by a slot on a page per variant, so the picture stays one file and every variant is a frame of its own

## Before handing it over

Open it in the studio (promos or mockups page, then edit motion). Every bar should have a readable name, every section a title, and dragging a bar should move what you expect.

The studio plays pages with its own runtime (`guest/motion.js`), not the hyperframes one, so a clean lint, snapshot or render doesn't prove the studio shows it. Check the moments that matter with the mcp's `capture_frame` and `at`, nested compositions above all.

A long piece whose point is near the end (an outro after a clip) gets `data-preview-start="<s>"` on its root, the canvas then plays and loops from there. `data-poster="<s>"` picks the second its still shows.

The piece's own `DESIGN.md` next to it gets the feedback and decisions of the round, see `piece-docs.md`.
