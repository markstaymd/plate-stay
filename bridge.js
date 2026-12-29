// Plate `withBlockId` <-> markstay bridge (source for plate-stay and the worked example).
//
// Plate's `@platejs/markdown` `serialize({ withBlockId: true })` wraps each block as
// an MDX-flow element `<block id="…">…</block>` with a 2-space-indented body, "to
// enable AI comment tracking". It is serialize-only: its own deserialize recovers no
// ids and turns each wrapper into a paragraph of literal `<block …>` text, so a heading,
// code block or quote inside it loses its type. Through 53.3.17 that also flattens the
// content and drops inline marks, which corrupts the document on re-import; from 53.3.18
// the paragraph keeps the source as raw text and a save writes it back. markstay supplies
// the missing half: a stable id (SPEC §6), a body hash as drift evidence (SPEC §8), and
// §9 recovery, all carried in an invisible trailing comment instead of a visible wrapper.
//
// This bridge is a string-level, fail-closed converter, NOT a general MDX parser. It
// honours Plate's own block boundaries (it never re-segments) and rejects any wrapper
// it cannot map 1:1 rather than silently corrupting it. It introduces no new marker
// syntax: `<block id>` is foreign input it translates; output is plain CommonMark +
// standard `<!-- stay: -->` markers.
//
// Supported subset (v1): a wrapper maps cleanly only when its dedented body is a
// single blank-line block (SPEC §5 baseline) AND that block is one of the four kinds
// validated against real Plate in Phase 0: a heading, a paragraph, a (single-
// paragraph) blockquote, or a CLOSED fenced code block with no internal blank line.
// Everything else fails closed with a clear UnsupportedPlateBlock error, and the
// reasons follow this adapter's supported subset:
//   - Lists: Plate wraps each list ITEM as its own `<block>`, but this adapter does
//     not implement the optional child identity in SPEC §§5.5-5.6. Its markers
//     identify whole blocks, so per-item ids have no mapping here.
//   - Loose / multi-paragraph blocks and fences with an internal blank line: under the
//     blank-line core (SPEC §5 baseline; CommonMark tree mode §5.2 is unimplemented)
//     these split into multiple blocks, so a single trailing marker would bind the
//     wrong chunk.
//   - Tables, thematic breaks, raw HTML blocks, unclosed fences: not validated against
//     Plate's wrapping in Phase 0, and an unclosed fence would swallow the trailing
//     marker. Rejected until a concrete consumer needs them.
//
// Reuses the published `markstay` npm package for hashing and marker serialization;
// adds no core primitives. (Consuming the package, not the umbrella's relative core,
// is the true consumer path and lets the public copy under tools/ run after `npm i`.)

import {
  bodyHash,
  asciiTrim,
  formatMarker,
  segmentBlankLine,
  parseDocument,
  fenceState,
} from "markstay";

// Written-hash precision: match `stamp`'s DEFAULT_HASH_LENGTH so bridged output is
// byte-identical to a stamped document.
const HASH_LENGTH = 12;

// Strict Plate wrapper grammar (the captured serializer subset, pinned in Phase 0):
// one double-quoted id attribute, nothing else. A line that begins a `<block` tag but
// does not match this is a malformed / extra-attribute open and is rejected, not
// guessed. The `[\s/>]` boundary keeps `<blockquote>` from reading as a `<block` tag.
const OPEN_RE = /^<block id="([A-Za-z0-9_-]+)">$/;
const CLOSE_RE = /^<\/block>$/;
const BLOCK_TAG_RE = /<block[\s/>]/;
const BLOCK_CLOSE_TAG_RE = /<\/block>/;

// Single-block kind detection over a dedented, single-chunk body (SPEC §5).
const LIST_ITEM_RE = /^[ \t]*([*+-]|\d{1,9}[.)])([ \t]|$)/;
const HEADING_RE = /^#{1,6}([ \t]|$)/;
const THEMATIC_BREAK_RE = /^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/;
// CommonMark 4.5: a close is indented at most three spaces and carries no info string.
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** True if `line` closes a fence opened by the run `open` (same character, as long). */
const closesFence = (line, open) => {
  const close = FENCE_CLOSE_RE.exec(line);
  return close !== null && close[1][0] === open[0] && close[1].length >= open.length;
};

/** `closesFence` as MDX reads it: with no indented code, a close has any indentation. */
const closesMdxFence = (line, open) => closesFence(line.replace(/^[ \t]+/, ""), open);

// A GFM table delimiter row: only pipes, dashes, colons and whitespace, with at least
// one pipe (distinguishes it from a thematic break) and one dash.
const isTableDelimiterLine = (l) =>
  /\|/.test(l) && /-/.test(l) && /^[ \t|:-]+$/.test(l);

// A markstay-shaped comment (HTML or MDX form).
const MARKER_LIKE = /<!--\s*stay:|\{\/\*\s*stay:/;

// SPEC §5 blank line: empty or only ASCII whitespace (space/tab/form-feed/vtab).
// Inlined (spec-pinned) so the bridge depends only on the markstay package's public
// surface, not a core internal.
const isAsciiBlankLine = (l) => /^[ \t\f\v]*$/.test(l);

/** A wrapper the bridge refuses to map (rather than corrupt). Carries the reason. */
export class UnsupportedPlateBlock extends Error {
  constructor(message) {
    super(message);
    this.name = "UnsupportedPlateBlock";
  }
}

const BYTE_ORDER_MARK = "\uFEFF";

/**
 * Split off one leading byte-order mark, which is not part of the document (SPEC §5.7),
 * as `[mark, text]`; the caller puts it back in front of its output. The split is made
 * here because a `markstay` core below 0.17 reads the mark as text.
 *
 * A second mark is text to the spec. A core from 0.17 sets one aside itself, so `text`
 * would lose it there and keep it below, and a document with two is refused instead.
 */
function splitByteOrderMark(md) {
  if (!md.startsWith(BYTE_ORDER_MARK)) return ["", md];
  const text = md.slice(1);
  if (text.startsWith(BYTE_ORDER_MARK)) {
    throw new UnsupportedPlateBlock(
      "document opens with two byte-order marks; only the first is set aside (SPEC §5.7)"
    );
  }
  return [BYTE_ORDER_MARK, text];
}

/** True if a fenced block (first line a fence opener) has a matching closing fence. */
function fenceClosed(lines) {
  const open = FENCE_OPEN_RE.exec(lines[0]);
  return open !== null && lines.slice(1).some((line) => closesMdxFence(line, open[1]));
}

// Why each non-accepted kind is rejected, for the fail-closed error message.
const REJECT_REASON = {
  list:
    "wraps a list item; this adapter does not implement child identity " +
    "(SPEC §§5.5-5.6 are optional under §16)",
  "unclosed-fence":
    "leaves a code fence unclosed; the trailing marker would land inside the fence",
  "thematic-break": "wraps a thematic break, not a v1-supported block kind",
  table:
    "wraps a table; Plate's table wrapping was not validated in Phase 0, rejected in v1",
  html: "wraps a raw HTML block, not a v1-supported block kind",
};

/**
 * Classify a dedented, single blank-line chunk into a supported kind or a rejection
 * reason. Accepted: "heading" | "paragraph" | "blockquote" | "fence". Anything else
 * is a key into REJECT_REASON.
 */
function classifyBlock(content) {
  const lines = content.split("\n");
  const first = lines[0];
  if (LIST_ITEM_RE.test(first)) return "list";
  // Whatever the block starts with, a marker after a fence left open is its content.
  // The empty first line keeps a U+FEFF opening the block text: as the first character of
  // what `fenceState` is given, a core from 0.17 takes it for a document's mark (SPEC §5.7).
  if (fenceState("\n" + content).openAfter.has(lines.length + 1)) return "unclosed-fence";
  if (HEADING_RE.test(first)) return "heading";
  if (first.startsWith(">")) return "blockquote";
  if (FENCE_OPEN_RE.test(first)) return fenceClosed(lines) ? "fence" : "unclosed-fence";
  if (THEMATIC_BREAK_RE.test(first)) return "thematic-break";
  if (lines.some(isTableDelimiterLine)) return "table";
  if (/^[ \t]*</.test(first)) return "html";
  return "paragraph";
}

const ACCEPTED = new Set(["heading", "paragraph", "blockquote", "fence"]);

// A blank-line chunk can still contain several Markdown blocks. Keep the new
// unindented read path within a conservative, unambiguous subset rather than
// assigning one id to a heading followed by prose, or to two adjacent headings.
function assertResavedBlock(content, kind, id) {
  const lines = content.split("\n");
  let single = false;
  if (kind === "heading") {
    single = lines.length === 1;
  } else if (kind === "fence") {
    const open = FENCE_OPEN_RE.exec(lines[0])[1];
    const closeAt = lines.findIndex((line, i) => i > 0 && closesFence(line, open));
    single = closeAt === lines.length - 1 &&
      (open[0] !== "`" || !lines[0].slice(open.length).includes("`"));
  } else {
    // Only a paragraph inside a quote is supported. Reject nested blocks, including
    // a quote's marker-only line, which separates its paragraphs without a blank.
    const paragraph = kind === "blockquote"
      ? lines.map((line) => line.startsWith(">") ? line.replace(/^> ?/, "") : line)
      : lines;
    // A definition can have escaped brackets or a label spanning several lines.
    // Refuse candidates conservatively: definitions can produce no editor block.
    single = !/^\[[\s\S]*\]:/m.test(paragraph.map((line) => line.trimStart()).join("\n")) &&
      paragraph.every((line, i) => {
        if (isAsciiBlankLine(line) || (i === 0 && /^[ \t]/.test(line))) return false;
        const start = line.trimStart();
        return !LIST_ITEM_RE.test(start) && !HEADING_RE.test(start) &&
          !THEMATIC_BREAK_RE.test(start) && !FENCE_OPEN_RE.test(start) &&
          !/^>|^[-=]+[ \t]*$/.test(start) &&
          (kind === "blockquote" || !/^(import|export)[ \t]/.test(start));
      });
  }
  // Flow/inline MDX expressions can disappear or split blocks in the plugin
  // reader. Leave them outside this string-level reader's whitespace extension.
  // Escaped punctuation and closed inline code cannot open an MDX construct.
  // Pair whole backtick runs of equal length. Multiline spans would gain literal
  // indentation when toPlate re-wraps them for the plugin reader, so refuse those.
  const prose = kind === "fence" ? "" : content.replace(
    /\\[\\`<{]|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g,
    (span) => {
      if (span.includes("\n")) single = false;
      return "";
    }
  );
  if (kind !== "fence" && /\{|<(?![ \t])/.test(prose)) single = false;
  if (!single) {
    throw new UnsupportedPlateBlock(
      `wrapper id="${id}" re-saved body is not an unambiguous single supported block`
    );
  }
}

/**
 * Convert Plate `withBlockId` Markdown into plain Markdown carrying markstay markers.
 *
 * For each `<block id="x">BODY</block>` wrapper whose dedented BODY is a single
 * supported block, emits the unwrapped body followed by a trailing
 * `<!-- stay:x hash=sha256:… -->` marker, carrying Plate's id `x` over VERBATIM (no
 * mint; Plate's default `nanoid(10)` is §6-valid). Throws UnsupportedPlateBlock on any
 * wrapper outside the supported subset, on a duplicate id, or on stray content.
 *
 * A leading byte-order mark stays the first character of the output, and none is added
 * (SPEC §5.7): where the first block's own text opens with U+FEFF, a blank line goes above
 * it, so the character is still text when the output is read back.
 *
 * @param {string} md Plate `withBlockId` output, including a plain editor's re-save.
 * @returns {string} plain Markdown + markstay markers (LF line endings).
 */
export function fromPlate(md) {
  const [mark, text] = splitByteOrderMark(md);
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const rendered = [];
  const seenIds = new Set();
  let i = 0;

  while (i < lines.length) {
    const ln = lines[i];
    if (isAsciiBlankLine(ln)) {
      i += 1;
      continue;
    }

    const open = OPEN_RE.exec(ln);
    if (!open) {
      if (/^<block[\s/>]/.test(ln)) {
        throw new UnsupportedPlateBlock(
          `malformed or extra-attribute <block> open: ${JSON.stringify(ln)}`
        );
      }
      throw new UnsupportedPlateBlock(
        `content outside a <block> wrapper: ${JSON.stringify(ln)}`
      );
    }
    const id = open[1];
    if (seenIds.has(id)) {
      throw new UnsupportedPlateBlock(
        `duplicate Plate id "${id}" across wrappers; markstay ids must be unique (SPEC §7)`
      );
    }
    seenIds.add(id);

    // Collect body lines up to the closing `</block>`. A nested `<block` or an
    // embedded `</block>` is rejected in either serializer whitespace style.
    const body = [];
    i += 1;
    let closed = false;
    for (; i < lines.length; i += 1) {
      const bl = lines[i];
      if (CLOSE_RE.test(bl)) {
        closed = true;
        i += 1;
        break;
      }
      if (BLOCK_TAG_RE.test(bl)) {
        throw new UnsupportedPlateBlock(`nested <block> in wrapper id="${id}"`);
      }
      if (BLOCK_CLOSE_TAG_RE.test(bl)) {
        throw new UnsupportedPlateBlock(`embedded </block> in wrapper id="${id}"`);
      }
      body.push(bl);
    }
    if (!closed) {
      throw new UnsupportedPlateBlock(`unterminated <block> wrapper id="${id}"`);
    }

    // withBlockId indents every body line by two spaces. A plain Plate save from
    // 53.3.18 leaves the body unindented, with blank lines just inside the wrapper.
    // Choose one style per wrapper; never strip individual code/continuation lines
    // just because they happen to start with two spaces.
    const first = body.find((l) => !isAsciiBlankLine(l));
    const indented = first?.startsWith("  ");
    if (!indented && first && /^[ \t]/.test(first)) {
      throw new UnsupportedPlateBlock(`unsupported body indentation in wrapper id="${id}"`);
    }
    if (indented && body.some((l) => !isAsciiBlankLine(l) && !l.startsWith("  "))) {
      throw new UnsupportedPlateBlock(`inconsistent body indentation in wrapper id="${id}"`);
    }
    const dedented = body
      .map((l) => (isAsciiBlankLine(l) ? "" : indented ? l.slice(2) : l))
      .join("\n");
    const chunks = segmentBlankLine(dedented);
    if (chunks.length === 0) {
      throw new UnsupportedPlateBlock(`empty <block> wrapper id="${id}"`);
    }
    if (chunks.length > 1) {
      throw new UnsupportedPlateBlock(
        `wrapper id="${id}" body is not a single block (loose/multi-paragraph, ` +
          `or a fenced block with an internal blank line , SPEC §5.2 tree mode territory)`
      );
    }
    const content = chunks[0][1];

    const kind = classifyBlock(content);
    if (!ACCEPTED.has(kind)) {
      throw new UnsupportedPlateBlock(
        `wrapper id="${id}" ${REJECT_REASON[kind] ?? "is not a v1-supported block kind"}`
      );
    }
    if (!indented) assertResavedBlock(content, kind, id);
    if (MARKER_LIKE.test(content)) {
      throw new UnsupportedPlateBlock(
        `wrapper id="${id}" body already contains a markstay-style marker`
      );
    }

    const hex = bodyHash(asciiTrim(content), HASH_LENGTH);
    rendered.push(content + "\n" + formatMarker({ id, hash: hex, syntax: "html" }));
  }

  // A blank line first keeps a U+FEFF that opens the first block text: as the first
  // character it would be read back as a byte-order mark (SPEC §5.7).
  const lead = rendered[0]?.startsWith(BYTE_ORDER_MARK) ? "\n" : "";
  return mark + lead + (rendered.length ? rendered.join("\n\n") + "\n" : "");
}

// Code-fence-aware guard. `toPlate` output crosses two readers that close a fence
// differently. markstay reads the core's line rule (`fenceState`, SPEC §3.3), where a closing
// fence is indented at most three spaces. Plate reads MDX, which has no
// indented code, so a fence opens and closes at any indentation; that also covers a fence
// indented under a list item, which the core's line rule can miss. A marker that either
// reading puts inside a fence, or on a fence delimiter line, is content and not a real
// marker, so the document is refused rather than mangled.
//
// Where an over-indented run ends a fence for MDX alone, the re-wrapped block can reach
// Plate as different blocks, or as literal text with no id, so that is refused too. Plate
// writes a longer outer fence around such a line, and that form converts. The line rule
// does not track list items, so a list item's fence that opens at most three spaces in and
// closes four or more columns in is refused with it, though CommonMark can read that as a
// close. No reading here sees a fence that opens on the same line as a container prefix
// (`> ~~~`, `- ~~~`).
function assertNoMarkerInFence(norm) {
  const lines = norm.split("\n");
  const { inside, openAfter } = fenceState(norm);
  const mdx = mdxFences(lines, isFenceOpener);
  // Any line starting with a run counts here, which can only refuse more.
  const loose = mdxFences(lines, () => true);
  lines.forEach((ln, i) => {
    const closesOnlyInMdx = mdx.closes.has(i) && openAfter.has(i + 1);
    if (closesOnlyInMdx && /^(?: {4}| {0,3}\t)/.test(ln)) {
      throw new UnsupportedPlateBlock(
        `over-indented fence run inside a code fence: ${JSON.stringify(ln)} (content to ` +
          `markstay, but Plate's MDX reader closes the fence there; use a longer outer fence)`
      );
    }
    const fenced = inside.has(i + 1) || mdx.inside.has(i) || loose.inside.has(i);
    if (fenced && MARKER_LIKE.test(ln)) {
      throw new UnsupportedPlateBlock(
        `markstay marker inside a code fence: ${JSON.stringify(ln)} ` +
          `(cannot be re-wrapped as a Plate <block>)`
      );
    }
  });
}

/** A backtick fence's info string holds no backtick (CommonMark 4.5). */
const isFenceOpener = (line, run) =>
  run[0] === "~" || !line.slice(line.indexOf(run) + run.length).includes("`");

/**
 * Fences as MDX reads them, opening and closing at any indentation. `inside` holds the
 * 0-based indexes of fenced lines, delimiters included; `closes` holds those of the
 * closing lines.
 */
function mdxFences(lines, opens) {
  const inside = new Set();
  const closes = new Set();
  let fence = null; // the opening run while a fence is open
  lines.forEach((ln, i) => {
    if (fence === null) {
      const run = FENCE_OPEN_RE.exec(ln)?.[1];
      if (!run || !opens(ln, run)) return;
      fence = run;
    } else if (closesMdxFence(ln, fence)) {
      closes.add(i);
      fence = null;
    }
    inside.add(i);
  });
  return { inside, closes };
}

/**
 * Convert markstay-marked Markdown back into Plate `withBlockId` form: re-wrap each
 * block that carries exactly one stay id as `<block id="x">…</block>` with a 2-space
 * indented body, dropping the marker (id-only round-trip; markstay's hash is its own
 * value-add, not Plate's to carry). Proves the mapping is lossless and lets a Plate
 * user round-trip through markstay with the ids and block types Plate's own deserialize
 * does not restore. Throws UnsupportedPlateBlock on an orphan/marker-in-fence/multi-id
 * block, or a fence that Plate's MDX reader would close early. A leading byte-order mark
 * stays in front of the first wrapper, and a document with two is refused (SPEC §5.7).
 *
 * @param {string} md markstay-marked Markdown.
 * @returns {string} Plate `withBlockId` Markdown (LF line endings).
 */
export function toPlate(md) {
  const [mark, text] = splitByteOrderMark(md);
  const norm = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  assertNoMarkerInFence(norm);

  const wrapped = [];
  for (const b of parseDocument(norm)) {
    if (b.index < 0) {
      throw new UnsupportedPlateBlock(
        `orphan marker(s) with no preceding block to wrap (line ${b.line})`
      );
    }
    if (b.markers.some((mk) => mk.malformed)) {
      throw new UnsupportedPlateBlock(`malformed marker on block at line ${b.line}`);
    }
    // §16: a marker carrying `subhash` addresses a child (a list item, §5.5, or a
    // table row, §5.6), and no reader may report it as the stay of the block that
    // contains it. Plate's `withBlockId` model has one id per block and no place to
    // put a child's, so the honest answer is to decline the document rather than
    // either promote the child's id to the container or drop its evidence on the
    // floor. Filtering alone would do the first half and still lose the marker,
    // since `b.content` arrives with markers already removed.
    if (b.markers.some((mk) => mk.hasSubhash)) {
      throw new UnsupportedPlateBlock(
        `block at line ${b.line} carries child identity (a subhash marker); Plate has ` +
          `no representation for it and the conversion would drop the child's evidence`
      );
    }
    const ids = b.markers.filter((mk) => mk.id).map((mk) => mk.id);
    if (ids.length === 0) {
      throw new UnsupportedPlateBlock(
        `block at line ${b.line} carries no stay id; cannot map to <block id>`
      );
    }
    if (ids.length > 1) {
      throw new UnsupportedPlateBlock(
        `block at line ${b.line} carries ${ids.length} stay ids; a <block> holds one`
      );
    }
    const indented = b.content
      .split("\n")
      .map((l) => (l === "" ? "" : "  " + l))
      .join("\n");
    wrapped.push(`<block id="${ids[0]}">\n${indented}\n</block>`);
  }

  return mark + (wrapped.length ? wrapped.join("\n\n") + "\n" : "");
}
