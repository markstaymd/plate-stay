# plate-stay

[![npm](https://img.shields.io/npm/v/plate-stay)](https://www.npmjs.com/package/plate-stay)
[![bundle size](https://img.shields.io/bundlephobia/minzip/plate-stay)](https://bundlephobia.com/package/plate-stay)
[![tests](https://img.shields.io/github/actions/workflow/status/markstaymd/plate-stay/test.yml?label=tests)](https://github.com/markstaymd/plate-stay/actions/workflows/test.yml)
[![types](https://img.shields.io/badge/types-included-blue)](https://www.typescriptlang.org/)
[![spec](https://img.shields.io/badge/spec-v1.13-blue)](https://markstay.org)
[![License](https://img.shields.io/npm/l/plate-stay)](./LICENSE)

A fail-closed bridge between [Plate](https://platejs.org)'s `withBlockId` Markdown
serializer and [markstay](https://markstay.org)'s stable block ids.

**A document carrying child identity is declined, not converted.** Version 1.3 lets a
direct list item carry its own stay under the reserved `subhash` key and version 1.6
does the same for a table body row, while §16 keeps segmenting and resolving them
**optional**. What §16 makes mandatory is a write-path shim this package honours (a
`subhash` marker is preserved verbatim and never given a container hash) plus one rule
binding every reader: such a marker must never be reported as the stay of the block
containing it. Plate's `withBlockId` holds one id per block and has nowhere to put a
child's, so converting would have to either promote the child's id to its container,
which that rule forbids, or drop the child's evidence. Both are worse than saying no, so
`toPlate` throws `UnsupportedPlateBlock` on any block carrying one. A custom key such as
`x-subhash` stays ordinary block metadata and converts normally. The Python reference
implements the sections themselves.

## Write-safety scope (§3.4)


`fromPlate` writes each block's marker on a separate line after its content,
using only the carried Plate id and its block hash. `serializeStay` delegates
marker insertion to `fromPlate`, so it uses the same placement. Neither writer
inserts a marker on a line that already contains content.

The bridge accepts headings, paragraphs, single-paragraph blockquotes, and
closed fenced code blocks without internal blank lines. It rejects list-item
wrappers and table wrappers with `UnsupportedPlateBlock`. Child identity
(§§5.5-5.6) is optional under §16 and is not implemented by this adapter. Neither
list-item carriers nor table-row carriers can be written here, so §3.4's
carrier refusals are unreachable.

## A leading byte-order mark (§5.7)

One U+FEFF at the start of a file is not part of the document. `fromPlate` and `toPlate`
set it aside, convert the text after it, and put it back as the first character, so the
result behind a mark is the result without one. The bridge does this itself, so it holds
for every `markstay` version in the package's range. Neither function adds a mark: where
the first block's own text opens with U+FEFF, `fromPlate` writes a blank line above it, so
the character is still text when the file is read back. Both reject a document that opens
with two marks, with `UnsupportedPlateBlock`. An editor value has
no place for the mark, so `deserializeStay` reads past it and `serializeStay` writes none.

## Child identity (§16)

`toPlate` rejects a document containing a marker with the exact `subhash` key,
including an invalid value, because the bridge has no child-identity mapping.
`deserializeStay` uses that conversion too. These read paths cannot promote a
child stay to its container or discard its child evidence during conversion.

## The problem

Plate's `@platejs/markdown` `serialize({ withBlockId: true })` wraps each block as
an MDX flow element, `<block id="…">…</block>` with a 2-space-indented body, "to
enable AI comment tracking". It is **serialize-only**: Plate's own deserialize
recovers no ids and turns each wrapper into a paragraph of literal `<block …>` text,
so a heading, code block or quote inside it loses its type. Through
`@platejs/markdown` 53.3.17 that paragraph also flattens the content and drops inline
marks, so re-importing corrupts the document. From 53.3.18 it keeps the source as raw
text and writes it back on save, which stops the corruption and still restores no id
and no block type. So the ids exist on the way out but there is no sound way back in,
and the visible wrapper leaks into the Markdown.

markstay supplies the missing half: a stable id ([SPEC §6](https://markstay.org)),
a body hash as drift evidence (§8), and §9 recovery, all carried in an invisible
trailing comment (`<!-- stay:… -->`) instead of a visible wrapper. `plate-stay`
maps between the two.

## Install

```sh
npm install plate-stay
```

Pulls in the [`markstay`](https://www.npmjs.com/package/markstay) core. Requires
Node >= 22.

## Usage

```js
import { fromPlate, toPlate, UnsupportedPlateBlock } from "plate-stay";

// Plate withBlockId output  ->  plain CommonMark + invisible markstay markers
const md = fromPlate(`<block id="aQ7bX1k9Lp">
  # Title
</block>`);
// => "# Title\n<!-- stay:aQ7bX1k9Lp hash=sha256:… -->\n"

// markstay-marked Markdown  ->  Plate withBlockId form (lossless round-trip)
const back = toPlate(md);

// Anything outside the supported 1:1 subset fails closed, it never silently corrupts.
try {
  fromPlate(listBearingPlateDoc);
} catch (e) {
  if (e instanceof UnsupportedPlateBlock) { /* handle / fall back */ }
}
```

The bridge is a string-level converter, **not** a general MDX parser. It honours
Plate's own block boundaries (it never re-segments) and introduces no new marker
syntax: `<block id>` is foreign input it translates; output is plain CommonMark
plus standard `<!-- stay: -->` markers, byte-identical to what `markstay`'s own
`stamp()` would produce.

## The plugin (editor-native): `plate-stay/plugin`

The `.` entry above runs on serialized `.md`. The optional `plate-stay/plugin` entry
integrates the same identity into a live [Plate](https://platejs.org) editor, so ids and
hashes are written and read at the editor's own markdown layer , no fork of Plate.

`@platejs/markdown` and `platejs` are **optional peer dependencies**: a string-bridge-only
install pulls none of Plate; the plugin uses the Plate you already have.

```js
import { createSlateEditor } from "platejs"; // or createPlateEditor in React
import { markstayMarkdown, serializeStay, deserializeStay, checkDrift } from "plate-stay/plugin";

// Build your editor with the configured markdown plugin in place of bare MarkdownPlugin:
const editor = createSlateEditor({ plugins: [markstayMarkdown], value });

serializeStay(editor);        // editor value -> CommonMark + invisible markstay markers
deserializeStay(editor, md);  // markstay-marked .md -> editor value, id + block type restored
checkDrift(editor);           // [{ id, was, now }] for each block changed since load
```

It supplies the two halves Plate's `withBlockId` leaves out: a **reader** (a `rules.block`
deserializer restores `node.id` and the block's real type, where native Plate turns the
wrapper into a paragraph of literal text and restores neither) and a **drift signal** (the
§8 body hash, so a comment bound to a block can tell when that block changed , the point of
"AI comment tracking"). Same fail-closed subset as the bridge.

## Supported subset (v1)

A wrapper maps cleanly only when its dedented body is a single blank-line block
(SPEC §5 baseline) **and** that block is one of the four kinds validated against
real Plate output: a heading, a paragraph, a single-paragraph blockquote, or a
**closed** fenced code block with no internal blank line.

Everything else throws `UnsupportedPlateBlock`. The rejections are honest spec
facts, not gaps to paper over:

- **Lists.** Plate wraps each list *item* as its own `<block>`, and while markstay does
  give a direct list item its own identity (SPEC §5.5), it addresses one *inside* its
  list under `subhash` rather than as a block of its own, so a per-item `<block id>` has
  nowhere to attach.
- **Any block carrying a `subhash` marker**, from §5.5 list items or §5.6 table rows.
  One id per `<block>` leaves nowhere to carry a child's, and §16 forbids reporting it
  as the container's stay, so the document is declined rather than misattributed.
- **Loose / multi-paragraph blocks, and fences with an internal blank line.** Under
  the blank-line core these split into multiple blocks, so a single trailing marker
  would bind the wrong chunk.
- **Tables, thematic breaks, raw HTML blocks, unclosed fences.** Not validated
  against Plate's wrapping, and an unclosed fence would swallow the trailing marker.
- **A fence holding an over-indented fence run, in `toPlate` only.** markstay reads a line
  indented four or more columns that is a run of the fence's own character, at least as
  long as the opener, as code, so `fromPlate` accepts it. Plate reads MDX, which closes the
  fence there, and the block can come back without its id. Plate itself writes a longer
  outer fence around such a line, and that form round-trips. The check does not track list
  items, so it also refuses a list item's fence that opens at most three spaces in and
  closes four or more columns in.

Failing closed is the point: it is the opposite of Plate's deserialize, which
flattens what it cannot represent.

## Tests

```sh
npm install
npm test          # node --test
```

The suite round-trips the supported corpus, asserts ids carry 1:1 and the output
lint-passes, and asserts every unsupported shape fails closed.

## License

MIT
