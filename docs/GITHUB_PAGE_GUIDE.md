# GitHub Page Guide

How the public GitHub page of Hivemind Desktop is written. Read this before you change `README.md`, `CHANGELOG.md`,
release notes or the screenshot gallery.

## Voice and style

- Write plain, everyday English. Say what the user can do now, then stop.
- Use short bullets that are easy to scan. One idea per bullet, the key words in bold at the start.
- No marketing language, no hype words, no exclamation marks.
- State facts that are true in the released version. Label anything optional as opt-in.
- Name a button by its text, never by its icon: write **Reroll** or "the timer button".

### No emoji and no icon characters

They are banned in `README.md`, `CHANGELOG.md`, this guide, release titles and release notes. A real icon character is
banned everywhere, also inside code; shortcodes and HTML entities are checked only outside Markdown code, where GitHub
turns them into icons.

| Banned | Allowed |
|---|---|
| Emoji and pictures: honey pot, bee, sparkles, flower, crown, gear, camera, paper clip, flags | Dashes: — and – |
| Check mark, cross mark, pencil, star and other dingbats | Middle dot · and bullet • |
| Reload, undo, diagonal and other icon arrows | Plain arrows: ← ↑ → ↓ |
| Play, stop, triangle, hexagon and other shapes, vertical dots | Multiplication sign × and math such as ≥ |
| The infinity sign used as a badge (write "no limit") | © ® ™ |
| Emoji shortcodes (a name between two colons) and HTML entities for any of these | HTML entities for plain print signs, such as `&amp;` and `&mdash;` |
| Icon-font characters and look-alike signs (menu lines, boxed plus or cross) | Curly quotes, the ellipsis … and accented letters |

- Named HTML entities work from a short allowed list in `scripts/plain_text_check.mjs`. Type other letters and signs directly.
- Put code such as `:hover:` in backticks, or the check reads it as a shortcode.
- Files must be saved as UTF-8. Unreadable bytes are refused, because they could hide a banned character.
- After you remove an icon, read the sentence again: no double spaces, no empty bold text, no missing word.

## README.md

Keep this order:

1. **Header:** app name, one sentence, links, then the main window screenshot.
2. **What it is:** one short paragraph.
3. **Features:** bullets grouped under Orchestration, Workspace, and Your tools and history.
4. **Screenshots — Complete Visual Tour:**
   - `### New in vX.Y` sections first, newest at the top, then the permanent groups.
   - Every feature release needs its own section with at least one real screenshot (`WRK-20`). Patch releases use the
     section of their series.
   - Screenshots use 100 % synthetic demo data. `npm run docs:screenshots` makes pictures 01 to 12 and
     `node scripts/v250_gallery_screenshots.mjs` makes 13 to 41. Add a new screen to the second script, regenerate
     `docs/screenshots/*.png` and look at every picture before you publish.
   - Every picture has alt text that describes it, and a caption of one or two sentences.
5. **Install**, including the build steps for developers.
6. **Chat commands**, **Privacy and account safety**, **Documentation**.
7. **License.**

An icon inside a screenshot is fine: it shows the real app. The caption and alt text still use words.

## CHANGELOG.md

- The newest version is at the top, as `## vX.Y.Z` with nothing else on that line.
- Dates are left out on purpose. The GitHub releases show them.
- One bold summary line per version, then bullets grouped by topic.
- Each bullet says what changed for the user. File names and rule IDs go in brackets after the bold title.
- Never remove or renumber an old version. Fixing its wording is fine if the facts stay the same.

## GitHub release notes

- Write a short plain-English summary of the fixes and features the user will notice, in a Markdown file.
- Leave out internal details that only matter to developers.
- Always publish with the script, never with `gh release create`:

```sh
node scripts/publish_release.mjs --tag vX.Y.Z --notes-file <path>
```

## Automatic checks

The rule is `WRK-28` in `docs/DESIGN_RULES.md`. Its guard check is `gates:github-page-plain-text`.

| Check | What it reads | When it runs |
|---|---|---|
| `node scripts/run_guards.mjs` | `README.md`, `CHANGELOG.md` and this guide | Before `npm run check`, the `npm` test and build scripts, in CI and before a release |
| `plainTextPreflight()` in `scripts/publish_release.mjs` | The release title, the `--notes-file` text and the same three files | Before any git or GitHub call when you publish; `--skip-git-check` does not switch it off |
| `readmeGalleryPreflight()` in `scripts/publish_release.mjs` (`WRK-20`) | The `vX.Y` section and every screenshot file | Before a release is created; `--skip-git-check` (isolated tests only) skips it |

- Both text checks use one helper, `scripts/plain_text_check.mjs`, so they can never disagree.
- A failure names the file, the line and the character, such as `README.md:29: emoji or icon character U+1F36F`.
- Fix the text. Do not widen the allowed list unless this guide and `WRK-28` change with it.
- The checks cannot see text typed by hand on github.com, so change releases only through the script.
