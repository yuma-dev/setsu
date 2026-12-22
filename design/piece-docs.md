# A doc per piece

Every mockup and promo the studio lists keeps its own doc, `DESIGN.md` in its folder (or the file a source's `doc` field in `local/sources.json` points at, for folders several sources share). It is the memory of that one piece: what the user asked for, what they said about each version, and what the look depends on. The next agent reads it before touching the piece and can carry on, polish it or rebuild it from scratch without the user repeating themselves.

A piece's doc is about that piece only. Its style is not a house style. When something holds for every promo or every mockup, it goes into `motion-authoring.md`, this file or the skill for that kind of work, and the piece's doc links there.

The agent tab and the mcp (`list_frames`, `doc`) point agents at it. The frame panel opens it.

Before changing a piece, read its doc, this file and `motion-authoring.md`. A promo is a hyperframes composition, so load the hyperframes skill too, before the first edit and not after. Reading only the piece's doc is not enough: it says what this piece needs, the other two say how every piece is written and kept.

## On the canvas

A piece is a source in `local/sources.json` with a `label` and a `note` on what it is for and what is open, its files split into `groups` that each say what is being picked, every file named and captioned in `items`, rounds nobody picked marked `dropped`, see "Boxes and groups" in `README.md`. The user watches pieces in the studio, so a round is handed over as frames there, not as renders: a new file goes into its group in the same turn, a long page gets `data-preview-start` and `data-poster` (see `motion-authoring.md`), and variants are separate pages side by side in one group.

## What goes in

Keep the headings, skip one that would be empty. Short lines, the user's words where they matter.

- **What it is.** One paragraph: the piece, its format (size, length, where it gets posted), the files (page, renders, assets), the current version and which render is the one to ship.
- **Brief.** What it is for and what it has to get across. Who it is for. Anything ruled out (no voice, no private clips) and why.
- **Feedback log.** Every round of the user's feedback, newest last, dated, with the version it was about. The user's own words for the points that decided something, then what was done about each. Keep points that were rejected or reverted too, with the reason, so nobody tries them again.
- **How the style was found.** References the user gave (links, files) and what was learned from them, the things that took a few rounds to get right, and what it looked like before it clicked. This is the part a rework needs most.
- **The style, what has to stay.** The rules the user signed off on, as a list. Colours, type, materials, how things move, how scenes hand over, sound. A rework keeps these unless the user changes them.
- **Structure.** How the piece is built: a scene list with times (or screens for a mockup), named constants it is timed to, the helpers that make its look, where each part lives in the file.
- **Gotchas.** Things that broke and why: renderer quirks, lint rules, layout traps. With the fix, so the next change doesn't bring them back.
- **Checks and tools.** How to lint, preview, render and check it, with the exact commands and paths. Which renders the user gets (with and without music).
- **Open.** What the user still wants, ideas not tried yet, known rough spots.

## Keeping it current

- feedback goes in the log in the same turn it is acted on, not at the end of a session
- a rule the user states goes into the style list too, not only the log
- when a version ships, update the current version and render in What it is
- don't copy code into the doc. name the constant, helper or line range, the file is the truth
- tools the piece needs live next to it or in a shared folder the doc names, not in a temp folder
