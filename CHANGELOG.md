# Changelog

## 1.9.23 (2026/12/16)

- Fixed Ctrl+A + Backspace inside a table cell: the cell is a nested contenteditable inside
  CodeMirror's contenteditable, where Chrome's native Select All does not select the cell text, so
  Backspace did nothing. Ctrl/Cmd+A now selects the cell's full text, letting one Backspace clear
  the cell (and commit the empty cell back to the Markdown).
- Restored accidentally rewritten dependency ranges in package-lock.json (color-convert,
  object-inspect, tslib) from earlier version bumps.
- Tests: Chrome regression for Ctrl+A + Backspace in a table cell (selection, focus stays in cell,
  one Backspace clears the cell, table remains and source is updated).
## 1.9.22 (2026/12/15)

- Renamed the extension identity everywhere to Readex: package name and extension ID (dirac808.readex), setting keys (
eadex.*), command IDs (dipe-readex.*), view and custom-editor IDs, CSS class/DOM IDs, default output directory (
eadex-output), storage file names, environment variables (READEX_*), translation placeholder prefixes, SVG asset name, tests and documentation.
- Added automatic upgrade migration: on activation the extension copies the legacy globalStorage (including dipe-notes.sqlite3) to the new extension storage and converts legacy stored settings, migrates and removes old VS Code settings keys, updates prompt placeholders and output-directory default values, and rewrites workbench.editorAssociations entries to the new view types. The extension now activates on onStartupFinished so this migration runs even before an editor is opened. Old installations (dirac808.paper-reader) should be uninstalled after upgrading.
- Fixed markdown note anchors not opening. Clicking a note anchor was captured by the editor's document click handler (moved the caret and swallowed the click), so the note button's own click listener never ran. The pointer/click handlers now skip note anchors, letting them emit openMarkdownAnnotationNote; added a Chrome regression test.
- Tests updated for the renamed IDs/CSS hooks and the note-anchor regression.## 1.9.21 (2026/12/15)

- Renamed the extension display name and user-visible labels from Paper Reader to Readex: the Extensions panel name, activity-bar view title, configuration page title, command palette labels, custom editor names, webview panel titles, notifications, diagnostics output channel, README and notices.
- Compatibility: the extension ID stays `dirac808.paper-reader`; setting keys (`paper-reader.*`), command IDs, custom-editor/view IDs, storage paths and environment variables are unchanged, so existing installs, settings, keybindings and notes continue to work.
- Tests updated for the renamed labels; no behavior changes.
## 1.9.20 (2026/12/15)

- Fixed pasting a copied table under a table inserting nothing on Windows. Clipboard text arrives
  with CRLF line endings; the paste handler called preventDefault and dispatched the CRLF text into
  CodeMirror, whose change spec only accepts LF, so the dispatch failed and the native paste was
  already cancelled. The handler now normalizes CRLF/CR to LF before inserting.
- Added a transaction-level fallback for hosts that deliver a paste as an already-inserted
  transaction without a ClipboardEvent: a single inserted table block directly under a table row
  gets its blank separator from the update listener. Normal text editing is untouched.
- Tests: the paste regression uses CRLF clipboard text exactly as Windows provides it and asserts
  exactly one blank separator, two tables and full cells/controls; a direct-insertion fallback case
  and a single adjacent-row case cover both paths.
## 1.9.19 (2026/12/15)

- Pasting copied table source immediately under another table now inserts a blank separator automatically. Without it GFM merges the pasted rows into the existing table, and the old widget hid them; afterwards the paste looked empty and the caret appeared misplaced.
- Block scanning now drops carried blocks superseded by freshly parsed syntax nodes (and deduplicates nodes returned by multiple scan ranges) and refreshes the decoration across the whole new block. A table extended by pasted/typed rows no longer leaves overlapping table blocks or shows a stale body.
- Tests: Chrome regression pastes a copied table under a table with a single trailing newline (verifying the blank separator, two tables, full cells and controls), and directly inserts adjacent rows to verify one table block with the new rows visible.
## 1.9.18 (2026/12/15)

- Fixed copying a table returning stale/truncated Markdown after the table had been edited or after text before it had been edited. Block widget DOM roots keep their original data-from/data-to when CodeMirror reuses the widget and maps the decoration range; the copy button sliced by those stale attributes, so pasting produced an empty or partial table. Ranges are now resynced from the current blocks after every document change.
- Fixed table cell edits landing in the wrong place after text before the table changed. Preserved table blocks only had their outer from/to mapped; their cached cell source ranges (and session from/to/model) stayed at the old offsets, so the next cell edit could insert into the divider or another row. Cached cell ranges and table sessions are now mapped with the same changes.
- Tests: Chrome regression edits text before a table and then copies the table, edits a cell and copies again, pastes that source into a blank line, and verifies both tables render with the right content and structural controls.## 1.9.17 (2026/12/15)

- Moved the table copy button out of the top band to the right gutter beside the header row, restoring the table's original 31px top padding. Display-math copy buttons stay at the top-right.
- Fixed controls disappearing on a pasted/copied second table. The table control layout queried the first .paper-reader-cm-table table in the document instead of the widget's own table, so a second table positioned its controls using the first table's geometry. Layout, control hit-testing, structural rebuilds, column resizing and control activation now resolve the table/session from the widget that owns them.
- Tests: Chrome regression for two tables in one document checks the 31px top padding, the copy button sitting right of the table, and the second table's controls appearing next to it.
## 1.9.16 (2026/12/15)

- Editing a table cell now uses a neutral light-grey background instead of the theme's blue-ish inactive selection colour.
- Display-math blocks (`...`, `\[...\]` and LaTeX environments) and tables now show a copy button at their top-right corner. Clicking it copies that block's complete Markdown source to the clipboard (the extension host writes it via `vscode.env.clipboard`) and briefly shows a check mark; it does not activate formula source editing or the table's click handling.
- Tests: Chrome regression coverage for copying display math and tables (including not entering edit mode), and for the neutral cell-focus colour. Guard assertions updated.
## 1.9.15 (2026/12/15)

- Typing a backslash inside a table cell no longer breaks the table. In a compact table (no spaces around the pipes), a trailing \ escaped the separator and made the whole table collapse; in the last column it was decoded together with the final pipe and displayed as a literal |. Edits re-encode the cell with minimal escaping (| -> \|, ambiguous backslashes doubled), and a pipe counts as a separator only after an even run of backslashes. LaTeX-style single backslashes such as \(x\) stay unchanged.
- The table is enclosed by a thin 1px outer border on all four sides, matching the inner grid lines.
- Structural table controls are easier to find and no longer disappear: moving the pointer anywhere over the table reveals the nearest row/column control; the append-row button now sits in a reserved bottom band inside the widget instead of outside its hover area; header-only tables also get column, append-row and delete-table controls.
- Tests: table model unit coverage for compact tables, trailing backslashes, escaped pipes and LaTeX backslashes; Chrome regression coverage for backslash typing in middle/last compact cells, the outer border, and hovering the append-row control.
## 1.9.14 (2026/12/15)

- Deleting characters no longer brings the deleted characters back after the caret. The extension host used to let VS Code document changes from its own older applyEdit writes arrive after a newer save had already updated the expected content; it treated that stale echo as an external edit and sent it back to the webview, which re-inserted the deleted text. Document writes are now serialized (MarkdownDocumentSync) and echoes of our own writes are ignored, while real external edits still propagate.
- Clicking the space below a table, code block, math block or image that ends the document without a trailing newline now creates the editable line after the block and puts the caret there. Previously the click mapped to position 0, and the area after a terminal table could not be used or selected. Blank-space clicks below the last line also use CodeMirror's end-of-document mapping instead of the content root.
- Tests: a MarkdownDocumentSync unit test simulates overlapping writes and stale echoes; the Chrome regression suite clicks below a terminal table, types after it, and drag-selects a paragraph that follows a table.
## 1.9.13 (2026/12/15)

- Opening or saving a Markdown document no longer rewrites math delimiters. Previously `\[...\]` display blocks were silently converted to `...` as soon as the editor opened and were written back on the next save. The editor now renders the author's delimiters in place and leaves the document text unchanged.
- Math format support is broader: besides `$...$`, `...`, `\(...\)` and `\[...\]`, top-level LaTeX environments such as `\begin{equation}...\end{equation}` and `\begin{align}...\end{align}` (plus star variants and aligned/array/cases/matrix environments) are recognized and rendered by KaTeX in both the live editor and the Markdown preview. Fenced code and inline code keep their math markers untouched.
- The explicit `Paper Reader: Normalize Markdown Math` command is unchanged and remains the only way to normalize `\[...\]` blocks to ``.
- Tests: assert the editor keeps a document with every delimiter form unchanged, that environments and inline forms are recognized, and that a code fence containing math markers stays code. Guard tests check the automatic normalizer is gone.
## 1.9.12 (2026/12/15)

- Clicking below a table and typing no longer loses the text. lezer keeps a non-blank line written right after a table inside the Table node, so the block widget replaced that line too and the text vanished behind it. The table's block now ends at its last real row, leaving the following line visible and editable.
- New tables no longer come with 'Value' in every body cell; body cells start empty.
- The header row is marked by bold text (font-weight 700), not by a blue tinted background.
- Tests updated: inserted tables assert empty body cells, the header weight/background, and the drag/typing checks seed the body cell first.
## 1.9.11 (2026/12/15)

- Remove the underline under headings for good. CodeMirror's default highlight style marks headings with text-decoration: underline, which sits on the inner spans and could not be removed by unhooking the heading line, so the editor now carries its own highlight style without it. h1/h2 keep the hairline from the previous release.
- Citations are no longer underlined either. The same default style underlined every link; the editor now marks links itself with the preview's link colour and no underline (hover shows one). References with no matching definition stay literal text with their brackets, the way the markdown preview treats them, instead of being collapsed into underlined "links".
- Tests updated: the heading selection check asserts the hairline and the absence of text-decoration, and the guard asserts the custom highlight style is in use.
## 1.9.10 (2026/12/15)

- Drop the heading underline. The markdown editor drew a 2px text underline under all six heading levels, which reads as emphasis rather than structure. Headings now follow the VS Code markdown preview: h1/h2 get a 1px hairline below (padding-bottom 0.3em, 18% foreground in light and dark themes) and h3-h6 get none; the sizes match the preview too (2em / 1.5em / 1.25em / 1em / 0.875em / 0.85em).
- Draw body text in the markdown preview font instead of the editor monospace font. The scroller inherited --vscode-editor-font-family, whose CJK fallback on Windows is a serif, so Chinese text did not match VS Code. The editor now uses the preview font stack and honours markdown.preview.fontFamily when it is set.
- Update the performance guard: assert the new heading hairline and the absence of text-decoration-line instead of the old underline assertions.
## 1.9.9 (2026/12/12)

- Speak MinerU 4.x. The remote client now creates a JSON task, uploads the bytes to the returned URL and polls `/v1/tasks/{id}`; the health check probes `/v1/tiers`, since a 4.x server has no `/health`.
- Submit every selected PDF in a single task, so the model is loaded once, and report per-file results in the configuration panel through the new **批量解析 PDF 为 Markdown** command.
- Default `mineru.apiUrl` to the t410 tailnet address (`http://100.104.70.99:8003/`), which forwards to the A100 on Quanta, and add a `mineru.tier` setting for the four 4.x tiers.
- Group the configuration panel by topic, add a one-line hint under the settings that changed behaviour, and add a **测试 MinerU 连接** button that reports the server version and round-trip time.
- Default the translation model to `deepseek-4.1-flash`.
## 1.6.2 (2026/12/02)

- Use the new book mark for the Activity Bar icon too. The sidebar still showed the old document-with-sparkle glyph, because the Activity Bar icon is a separate SVG (`media/paper-reader.svg`) from the Marketplace listing image. It is now the same Codicon book glyph, so the sidebar, the Marketplace tile and the icon inside the editor agree.

## 1.6.1 (2026/10/19)

- Render inline marks inside table cells: `**bold**`, `*italic*` and `` `code` `` show as formatting at rest, and the cell switches to its Markdown source while it is being edited, so the caret still moves over plain text.
- Render inline math inside table cells, in both `$...$` and `\(\Xi_\rho\)` form, including formulas inside emphasis such as `**\(\Xi_\rho\)**`.
- Give every table column an equal share of the width, fill the editor's content width, and wrap long cell text inside its own column instead of letting one long cell squeeze the others.
- Published to the VS Code Marketplace as [dirac808.paper-reader](https://marketplace.visualstudio.com/items?itemName=dirac808.paper-reader).
- Let a column's width be adjusted by dragging the column border in the header. The ratio is written into the divider row (how many dashes each column marker has), so the width survives a reload and other Markdown tools keep reading the row as alignment.
- Accept `\(\Xi_\rho\)` for inline math in prose too. MinerU writes formulas that way; the document is no longer required to use `$...$`.
- Fix a table showing stale content after the document was replaced: a host update could change a table's cells without moving its range, and the editor then kept the previously mounted cells.
- Fix a first keystroke typed into a cell that holds only whitespace never reaching the document: the cell's editable range could end before it started, so the commit failed and the text disappeared on the next render.
- Make the browser test suites exit cleanly on Windows instead of hanging in profile cleanup, and stop a locked temp directory from turning a passing run into a failure.

## 1.6.0 (2026/10/06)

- Edit Markdown tables in place: click a cell to type, and the table stays rendered instead of collapsing into Markdown source.
- Place the caret exactly where you click inside a cell, and allow selecting text by dragging inside a cell.
- Add controls outside the table body for every structural edit: insert or delete a row, insert or delete a column, append a row or column, and delete the table.
- Sit every control where its meaning reads. The insert control sits on the junction it splits and the delete control on the row or column it removes, both hugging the table: a `+` sits on the column boundary two pixels above the table, a `×` above its column's centre, and the row controls share a lane flush against the table's left edge.
- Reveal a control only when the pointer is near the boundary it belongs to, always reveal the control being pointed at, and keep it clickable while the pointer travels onto it.
- Keep every click inside the table widget from reaching the editor, so pressing the thin margin around a table no longer moves the cursor off the table and collapses it into source.
- Stretch every cell to the full height of its table cell, so the whole box a reader sees belongs to that cell and a click anywhere inside it lands there.
- Measure a row from its `<tr>` rather than from its first cell, so a row controls stay put when a later column wraps onto another line, and refresh the controls whenever the table's geometry changes.
- Remove the table card frame and the focus box around the edited cell, so a table looks like a rendered Markdown table again.
- Commit cell text with a single minimal transaction once typing settles, and reuse the mounted table so focus and the caret survive typing.
- Hide the ATX heading marker in the rendered view: `## Title` shows as a styled `Title`, while the `#` characters stay in the document and in the saved file.
- Add table model unit tests covering parse/serialize round trips, empty cells, escaping, alignment and repeated row/column edits, and extend the browser suite with in-place editing, caret placement, drag selection and real-mouse checks for the controls.

## 1.5.0 (2026/09/23)

- Rebuild the Markdown editor interaction path around CodeMirror 6 as the single source of truth.
- Fix exact caret placement across prose, headings, quotes, code, tables, and rendered math, including equation tags.
- Restore forward and reverse drag selection while keeping single-click placement stable.
- Update visible block indexes incrementally and cache KaTeX source glyph hit maps to reduce repeated work.
- Add strict cursor regression tests and long-document performance guards.
- Document the root causes and five-stage refactor in `log.md`.

## 1.2.2 (2022/12/23)

- Fix about rendering Unicode characters

## 1.2.1 (2022/12/12)

- Update PDF.js to 3.1.81-legacy
- Restore scroll position during reload (#136)
- Run under remote development (#100)

### Thank you

- @kfigiela Run extension locally when using remote development #100
- @Daniel-Atanasov fix: Fix scroll location and flickering during reload #136

## 1.2.0 (2021/12/15)

- Allow pdf viewer to work in an untrusted workspace (#102)
- Bump version of PDF.js to Stable (v2.10.377) (#120)

### Bug fixes

- Support Unicode in PDF by passing the right cMapUrl to pdf.js (#116)
- Preserve the current page number and zoom level on reload (#121)

### Thank you
- @lramos15 Added settings about untrusted workspaces. #102
- @aifreedom Fixed bug about Unicode charactors. #116
- @simon446 Bump pdf.js version. #120
- @zamzterz Fixed to preserve page number and scale on reload. #121

## 1.1.0 (2020/07/13)

- The issue about extension view is resolved.
  + Remove message shown on loaded. 
- Support default viewer settings
  + cursor (**hand** or tool)
  + scale (**auto**, page-actual, etc...)
  + sidebar (**hide** or show)
  + scrollMode (**vertical**, horizontal or wrapped)
  + spreadMode (**none**, odd or even)

## 1.0.0 (2020/06/18)

- [Change extension API](https://github.com/microsoft/vscode/issues/77131)
- Resolve known issues about showing pdf preview.
- Upgrade PDF.js to 2.4.456

## 0.6.0 (2020/04/10)

- Support auto reload (#52)
- Migrate vscode-extension packages

### Thank you
- @GeorchW Implemented auto-refresh ( #11 )  #52

## 0.5.0 (2019/02/25)

- Recovery for working even VSCode 1.31.x.
- Avoid nested `<iframe>`.

## 0.4.3 (2018/11/28)

- Recovery for working even VSCode 1.30.0.

## 0.4.2 (2018/11/28)

- Revive display state on load VSCode.
- [Event-Stream Package Security Update](https://code.visualstudio.com/blogs/2018/11/26/event-stream)

## 0.4.0 (2018/11/9)

- Migrate vscode internal api. Due to [Microsoft/vscode#62630](https://github.com/Microsoft/vscode/issues/62630)
- Upgrade PDF.js to 2.1.36

## 0.3.0 (2018/6/6)

- Upgrade PDF.js to 1.9.926 (#23)

### Thank you
- @Kampfgnom bump to pdf.js version #23

## 0.2.0 (2017/1/12)

- Fixed displaying on linux (#5)
- Be able to open PDF from context menu in explorer now (#6)

### Thank you
- @serl support for context menu in explorer #6

## 0.1.0 (2016/11/30)

- Add extension icon.
- Use all PDF.js [Pre-built](https://mozilla.github.io/pdf.js/getting_started/#download) files.

## 0.0.2 (2016/11/24)

- consistent file icon

## 0.0.1 (2016/10/25)

- Initial release.
