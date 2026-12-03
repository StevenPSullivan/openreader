import type { ParsedPdfBlockKind } from '../../api/types';

export interface PdfTextItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  // Where the baseline crosses the box as drawn (before any clipping), as a
  // share of its height from the top, when it is known.
  baselineShare?: number;
  // How far the box was moved down to the top page edge, as a share of its
  // height, when its top was clipped there.
  clippedShare?: number;
}

export interface LayoutRegion {
  bbox: [number, number, number, number];
  label: ParsedPdfBlockKind;
  confidence?: number;
}

const NON_TEXT_REGION_LABELS = new Set<LayoutRegion['label']>(['chart', 'image', 'table', 'seal']);
const TEXT_ASSIGNABLE_LABELS = new Set<LayoutRegion['label']>([
  'abstract',
  'algorithm',
  'aside_text',
  'content',
  'doc_title',
  'figure_title',
  'footer',
  'footnote',
  'formula_number',
  'header',
  'number',
  'paragraph_title',
  'reference',
  'reference_content',
  'text',
  'vision_footnote',
  'formula',
]);

function centroid(item: PdfTextItem): { x: number; y: number } {
  return {
    x: item.x + item.width / 2,
    y: item.y + item.height / 2,
  };
}

function contains(region: LayoutRegion, item: PdfTextItem): boolean {
  const c = centroid(item);
  return c.x >= region.bbox[0] && c.x <= region.bbox[2] && c.y >= region.bbox[1] && c.y <= region.bbox[3];
}

// A box too far off to place, as a font ascent overflowing at the render
// scale gives, locates no baseline.
const baselineOf = (item: PdfTextItem) => {
  if (item.baselineShare === undefined) return undefined;
  const baseline = item.y + item.height * item.baselineShare;
  return Number.isFinite(baseline - item.height * (item.clippedShare ?? 0)) ? baseline : undefined;
};
// The baseline of a located run's true box, as a box clipped by the top page
// edge is moved down.
const trueBaselineOf = (run: PdfTextItem) => baselineOf(run)! - run.height * (run.clippedShare ?? 0);
// Upstream reads boxes whose tops are this close as one line; runs whose
// baselines are this close share one.
const LINE_TOLERANCE = 2;
const topsMatch = (a: PdfTextItem, b: PdfTextItem) => Math.abs(a.y - b.y) <= LINE_TOLERANCE;
const byTop = (a: PdfTextItem, b: PdfTextItem) => (topsMatch(a, b) ? a.x - b.x : a.y - b.y);
const middleOf = (item: PdfTextItem) => item.y + item.height / 2;
const widest = (runs: PdfTextItem[]) => runs.reduce((a, b) => (b.width > a.width ? b : a));
const gapBetween = (a: PdfTextItem, b: PdfTextItem) => Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width));
const verticalOverlap = (a: PdfTextItem, b: PdfTextItem) => (
  Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
);
const reachesPast = (run: PdfTextItem, other: PdfTextItem) => (
  run.y < other.y || run.y + run.height > other.y + other.height
);
// A run's middle lies within the other's box.
const level = (run: PdfTextItem, other: PdfTextItem) => (
  other.y <= middleOf(run) && middleOf(run) <= other.y + other.height
);
// Positions this close are the same position, as PDF glyph positions are rounded.
const ROUNDING = 1;

// Runs set apart: they overlap horizontally beyond rounding only when one is
// level with the other, by less than half the narrower width, as a kerned pair
// does.
const setApart = (run: PdfTextItem, other: PdfTextItem, levelWith: boolean) => {
  const gap = gapBetween(run, other);
  return gap > -ROUNDING || (levelWith && gap > -Math.min(run.width, other.width) / 2);
};

// Each run of one set is set apart from each run of the other, either level
// with the other, or with `alike` is of its height, as a letter and its accent
// drawn as separate runs at one origin are. For each run of the first, only the
// runs of the second that start before its end and reach past its start are
// checked.
function sideBySide(a: PdfTextItem[], b: PdfTextItem[], alike = false) {
  const byX = [...b].sort((p, q) => p.x - q.x);
  let furthest = Number.NEGATIVE_INFINITY;
  const reach = byX.map((run) => (furthest = Math.max(furthest, run.x + run.width)));
  for (const run of a) {
    let low = 0;
    let high = byX.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (byX[middle]!.x < run.x + run.width) low = middle + 1;
      else high = middle;
    }
    for (let index = low - 1; index >= 0 && reach[index]! > run.x; index -= 1) {
      const other = byX[index]!;
      if (!(alike && run.height === other.height) && !setApart(run, other, level(run, other) || level(other, run))) {
        return false;
      }
    }
  }
  return true;
}

function cachedPerRun<T>(compute: (run: PdfTextItem) => T): (run: PdfTextItem) => T {
  const cache = new Map<PdfTextItem, T>();
  return (run) => {
    if (!cache.has(run)) cache.set(run, compute(run));
    return cache.get(run)!;
  };
}

// Runs of one size and font metrics (their baseline at one share of their
// height) on one baseline that touch within rounding are pieces of one run, as
// pdf.js may split a string, such as a note number at its brackets, unless
// another run on the line starts where the next piece does, as a letter and its
// accent drawn at one origin do, or a smaller run level with the next piece
// starts after the piece before it and by the next one's start, as a mark set
// over the join does. Returns each run they make up, mapped to its pieces left
// to right.
function joinPieces(items: PdfTextItem[]): Map<PdfTextItem, PdfTextItem[]> {
  const joined = new Map<PdfTextItem, PdfTextItem[]>();
  const located = items.filter((run) => baselineOf(run) !== undefined);
  // The first of these runs, by x, starting at or after x.
  const firstFrom = (runs: PdfTextItem[], x: number) => {
    let low = 0;
    let high = runs.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (runs[middle]!.x < x) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  // Runs by baseline, two units to a row, each row by x.
  const rowOf = (run: PdfTextItem) => Math.floor(trueBaselineOf(run) / LINE_TOLERANCE);
  let rows: Map<number, PdfTextItem[]> | undefined;
  // The furthest any run's baseline lies from its box's middle.
  let offset = 0;
  // The rows holding every run on the run's baseline or with its middle in the
  // run's box: within half its height and twice that offset of its baseline.
  const rowsNear = (run: PdfTextItem) => {
    if (!rows) {
      rows = new Map();
      for (const other of located) {
        const known = rows.get(rowOf(other));
        if (known) known.push(other);
        else rows.set(rowOf(other), [other]);
        offset = Math.max(offset, Math.abs(trueBaselineOf(other) - middleOf(other)));
      }
      for (const row of rows.values()) row.sort((a, b) => a.x - b.x);
    }
    const row = rowOf(run);
    const reach = Math.ceil(Math.max(run.height / 2 + 2 * offset, LINE_TOLERANCE) / LINE_TOLERANCE) + 1;
    // A run spanning more rows than there are, as a malformed font size or text
    // far off the page makes, takes those within its reach, as does one on rows
    // past the safe integers, where counting would not advance.
    if (2 * reach >= rows.size || !Number.isSafeInteger(Math.abs(row) + reach)) {
      return [...rows].filter(([at]) => Math.abs(at - row) <= reach).map(([, others]) => others);
    }
    const near: PdfTextItem[][] = [];
    for (let at = row - reach; at <= row + reach; at += 1) near.push(rows.get(at) ?? []);
    return near;
  };
  // Another run than the pieces starts where the run does on its line, or
  // after the last piece's start and by the run's: one smaller than the run,
  // its middle in the run's box, or one whose baseline is unknown, its box
  // crossing the run's.
  const unplaced = items.filter((run) => baselineOf(run) === undefined).sort((a, b) => a.x - b.x);
  const startsBetween = (pieces: PdfTextItem[], run: PdfTextItem) => {
    const previous = pieces[pieces.length - 1]!;
    return [...rowsNear(run), unplaced].some((others) => {
      for (let index = firstFrom(others, Math.min(previous.x, run.x - ROUNDING));
        index < others.length && others[index]!.x <= run.x + ROUNDING; index += 1) {
        const other = others[index]!;
        // Earlier pieces start before the window, or a run there would have
        // kept the piece after them apart.
        if (other === run || other === previous) continue;
        const after = other.x > previous.x;
        if (others === unplaced ? after && other.y < run.y + run.height && run.y < other.y + other.height
          : (other.x >= run.x - ROUNDING && Math.abs(trueBaselineOf(other) - trueBaselineOf(run)) <= LINE_TOLERANCE)
            || (after && other.height < run.height && level(other, run))) return true;
      }
      return false;
    });
  };
  located.sort((a, b) => a.height - b.height || a.baselineShare! - b.baselineShare! || trueBaselineOf(a) - trueBaselineOf(b));
  for (let start = 0; start < located.length;) {
    const first = located[start]!;
    let end = start + 1;
    while (end < located.length && located[end]!.height === first.height
      && located[end]!.baselineShare === first.baselineShare
      && trueBaselineOf(located[end]!) - trueBaselineOf(first) <= ROUNDING) end += 1;
    const band = located.slice(start, end).sort((a, b) => a.x - b.x);
    start = end;
    for (let index = 0; index < band.length;) {
      const pieces = [band[index]!];
      let right = pieces[0]!.x + pieces[0]!.width;
      // Each piece starts after the one before it, so runs drawn at one origin keep their order.
      for (index += 1; index < band.length && Math.abs(band[index]!.x - right) <= ROUNDING
        && band[index]!.x > pieces[pieces.length - 1]!.x
        && !startsBetween(pieces, band[index]!); index += 1) {
        pieces.push(band[index]!);
        right = Math.max(right, band[index]!.x + band[index]!.width);
      }
      if (pieces.length > 1) {
        const text = pieces.map((piece) => piece.text).join('');
        joined.set({ ...pieces[0]!, text, width: right - pieces[0]!.x }, pieces);
      }
    }
  }
  return joined;
}

// Unicode's combining marks, and the spacing accents Poppler combines with
// their letter when a font draws them as glyphs of their own: a run that
// starts with one, and a run of them only.
const STARTS_MARKED = /^[\p{M}`¨¯´¸ˆˇ˘˙˚˛˜˝]/u;
const MARKS_ONLY = /^[\p{M}`¨¯´¸ˆˇ˘˙˚˛˜˝]+$/u;
// Poppler's limits for that: a diacritic's middle within this share of its
// letter's width of the letter's middle, and its baseline within this share of
// the letter's height of the letter's.
const MARK_MIDDLE = 0.3;
const MARK_BASELINE = 0.4;

// Runs starting with a diacritic, each with the run whose letter it marks, as
// Poppler combines them: the run drawn just before it, or else just after it,
// marks it when it lies over that run's last letter, and it then reads after
// the run, or when it is only diacritics over that run's first letter, and it
// then reads before the run. A run's letters are taken as of one width, and a
// diacritic is no letter, though Unicode counts some as letters (`ˆ`). Runs
// whose baseline is unknown, as on a rotated page, mark none.
function diacriticsOf(runs: PdfTextItem[]) {
  const after = new Map<PdfTextItem, PdfTextItem[]>();
  const before = new Map<PdfTextItem, PdfTextItem[]>();
  // The run each diacritic reads with. As that is a run drawn next to it, two
  // runs that would read with each other, as runs of almost no width drawn at
  // one place could, are the only loop; the second reads in place, so each is
  // read.
  const baseOf = new Map<PdfTextItem, PdfTextItem>();
  runs.forEach((diacritic, index) => {
    if (!STARTS_MARKED.test(diacritic.text) || baselineOf(diacritic) === undefined) return;
    const only = MARKS_ONLY.test(diacritic.text);
    const middle = diacritic.x + (only ? diacritic.width : diacritic.width / [...diacritic.text].length) / 2;
    for (const run of [runs[index - 1], runs[index + 1]]) {
      if (!run || baselineOf(run) === undefined) continue;
      if (Math.abs(trueBaselineOf(diacritic) - trueBaselineOf(run)) >= run.height * MARK_BASELINE) continue;
      // Its letters, each with the combining marks after it; a run of those
      // marks only has none.
      const letters = run.text.match(/\P{M}\p{M}*/gu);
      if (!letters) continue;
      const width = run.width / letters.length;
      // Its first and last letters past spaces at its ends, as Poppler skips spaces.
      const first = letters.findIndex((letter) => !/^\s/u.test(letter));
      const last = letters.findLastIndex((letter) => !/^\s/u.test(letter));
      const over = (index: number) => /[\p{L}\p{N}]/u.test(letters.at(index)!) && !STARTS_MARKED.test(letters.at(index)!)
        && Math.abs(middle - (run.x + width * (index + 0.5))) < width * MARK_MIDDLE;
      const marks = over(last) ? after : only && over(first) ? before : undefined;
      if (!marks || baseOf.get(run) === diacritic) continue;
      marks.set(run, [...(marks.get(run) ?? []), diacritic]);
      baseOf.set(diacritic, run);
      return;
    }
  });
  return { after, before, baseOf };
}

// Reads runs line by line. A line is the runs on one baseline, so runs of
// different sizes or fonts on it, such as an inline citation or a larger table
// value, read in place by x, and a run tall enough to reach into the line
// above still reads on its own. A superscript, subscript or note number reads
// with the word it is set off, and a drop cap opens the lines beside it. A run
// clipped by the top page edge is read by its true box. Runs whose baseline is
// unknown, as on a rotated page, keep the top order. Also gives the run each
// diacritic reads with.
function sortReadingOrder(items: PdfTextItem[]) {
  // Each diacritic drawn as its own run reads with the run whose letter it marks.
  const { after, before, baseOf } = diacriticsOf(items);
  const attached = new Set([...after.values(), ...before.values()].flat());
  const unmarked = attached.size === 0 ? items : items.filter((run) => !attached.has(run));
  // Each run made of pieces reads as one, in its leftmost piece's place.
  const joined = joinPieces(unmarked);
  const runOf = new Map<PdfTextItem, PdfTextItem | undefined>();
  for (const [run, pieces] of joined) pieces.forEach((piece, index) => runOf.set(piece, index === 0 ? run : undefined));
  const originals = new Map<PdfTextItem, PdfTextItem>();
  const kept = unmarked.flatMap((run) => (runOf.has(run) ? (runOf.get(run) ? [runOf.get(run)!] : []) : [run]));
  const runs = kept.map((run) => {
    if (!run.clippedShare || baselineOf(run) === undefined) return run;
    const unclipped = { ...run, y: run.y - run.height * run.clippedShare };
    originals.set(unclipped, run);
    return unclipped;
  });
  const read = readByLines(runs, (run) => originals.get(run) ?? run);
  const ordered = originals.size === 0 ? read : read.map((run) => originals.get(run) ?? run);
  const whole = joined.size === 0 ? ordered : ordered.flatMap((run) => joined.get(run) ?? [run]);
  if (attached.size === 0) return { ordered: whole, baseOf };
  // A run read after a letter may hold the next diacritic in turn, as the
  // raised accents of a line of capitals do. A run read before a letter is
  // only diacritics, so holds none, and no chain loops: each run is read once.
  const chained = whole.flatMap((run) => {
    const chain: PdfTextItem[] = [];
    const pending = [run];
    while (pending.length > 0) {
      const next = pending.pop()!;
      chain.push(...(before.get(next) ?? []), next);
      pending.push(...[...(after.get(next) ?? [])].reverse());
    }
    return chain;
  });
  return { ordered: chained, baseOf };
}

// `drawn` gives a run's box as drawn, clipped or not.
function readByLines(items: PdfTextItem[], drawn: (run: PdfTextItem) => PdfTextItem): PdfTextItem[] {
  const topOrder = [...items].sort(byTop);
  const located = topOrder.filter((run) => baselineOf(run) !== undefined);
  if (located.length === 0) return topOrder;

  // Runs on one baseline, top to bottom: those within rounding of its first,
  // and those on a baseline within the line tolerance of it that sit side by
  // side with them, as runs placed one by one may, or overlap only runs of
  // their height. A mark raised onto that baseline from the line below lies
  // over one of its runs and is smaller.
  const groups: PdfTextItem[][] = [];
  const close = (exact: PdfTextItem[]) => {
    const last = groups.at(-1);
    if (last && baselineOf(exact[0]!)! - baselineOf(last[0]!)! <= LINE_TOLERANCE && sideBySide(last, exact, true)) {
      last.push(...exact);
    } else {
      groups.push(exact);
    }
  };
  let exact: PdfTextItem[] = [];
  for (const run of [...located].sort((a, b) => baselineOf(a)! - baselineOf(b)!)) {
    if (exact.length > 0 && baselineOf(run)! - baselineOf(exact[0]!)! > ROUNDING) {
      close(exact);
      exact = [];
    }
    exact.push(run);
  }
  close(exact);
  const groupOf = new Map<PdfTextItem, PdfTextItem[]>();
  for (const group of groups) for (const run of group) groupOf.set(run, group);

  // Every rule below relates runs whose boxes or baselines meet. So a run is
  // compared only with the baselines, top to bottom, that lie within the
  // tallest extent (box and baseline) of its own; a baseline's runs are within
  // the line tolerance and rounding of its first.
  const extent = (run: PdfTextItem) => {
    const baseline = baselineOf(run)!;
    return { top: Math.min(run.y, baseline), bottom: Math.max(run.y + run.height, baseline) };
  };
  const tallest = located.reduce((most, run) => {
    const { top, bottom } = extent(run);
    return Math.max(most, bottom - top);
  }, 0);
  const groupBaselines = groups.map((group) => baselineOf(group[0]!)!);
  const groupsNear = cachedPerRun((run) => {
    const { top, bottom } = extent(run);
    let low = 0;
    let high = groups.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (groupBaselines[middle]! < top - tallest - LINE_TOLERANCE - ROUNDING) low = middle + 1;
      else high = middle;
    }
    const found: PdfTextItem[][] = [];
    for (let index = low; index < groups.length && groupBaselines[index]! <= bottom + tallest; index += 1) {
      found.push(groups[index]!);
    }
    return found;
  });
  const rank = new Map(topOrder.map((run, index) => [run, index]));

  // Along a baseline, a run is compared only with the runs within its reach:
  // each baseline's runs are kept by x with the furthest right edge so far, so
  // the runs reaching into a span are found without passing the whole line.
  type Row = { byX: PdfTextItem[]; reach: number[]; widest: PdfTextItem; minHeight: number; maxHeight: number };
  const rows = new Map<PdfTextItem[], Row>();
  const rowOf = (group: PdfTextItem[]): Row => {
    let row = rows.get(group);
    if (!row) {
      const byX = [...group].sort((a, b) => a.x - b.x);
      let furthest = Number.NEGATIVE_INFINITY;
      let minHeight = Number.POSITIVE_INFINITY;
      let maxHeight = Number.NEGATIVE_INFINITY;
      for (const run of group) {
        minHeight = Math.min(minHeight, run.height);
        maxHeight = Math.max(maxHeight, run.height);
      }
      row = {
        byX,
        reach: byX.map((run) => (furthest = Math.max(furthest, run.x + run.width))),
        widest: widest(group),
        minHeight,
        maxHeight,
      };
      rows.set(group, row);
    }
    return row;
  };
  // The runs of a baseline that start at or before `to` and end at or after `from`.
  const across = (group: PdfTextItem[], from: number, to: number) => {
    const { byX, reach } = rowOf(group);
    let low = 0;
    let high = byX.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (byX[middle]!.x <= to) low = middle + 1;
      else high = middle;
    }
    const found: PdfTextItem[] = [];
    for (let index = low - 1; index >= 0 && reach[index]! >= from; index -= 1) {
      if (byX[index]!.x + byX[index]!.width >= from) found.push(byX[index]!);
    }
    return found;
  };
  // A baseline's runs by x; one of a single run needs no index.
  const byXOf = (group: PdfTextItem[]) => (group.length === 1 ? group : rowOf(group).byX);
  // A baseline's runs other than the given one: the first, the leftmost and the widest.
  const firstOther = (group: PdfTextItem[], run: PdfTextItem) => (group[0] === run ? group[1] : group[0]);
  const leftmostOther = (group: PdfTextItem[], run: PdfTextItem) => {
    const byX = byXOf(group);
    return byX[0] === run ? byX[1] : byX[0];
  };
  const widestOther = (group: PdfTextItem[], run: PdfTextItem) => {
    if (group.length === 1) return firstOther(group, run);
    const row = rowOf(group);
    return row.widest === run ? widest(group.filter((other) => other !== run)) : row.widest;
  };

  // The height of a line's shortest run.
  const shortest = new Map<PdfTextItem[], number>();
  const shortestOf = (group: PdfTextItem[]) => {
    let height = shortest.get(group);
    if (height === undefined) {
      height = group.reduce((low, other) => Math.min(low, other.height), Infinity);
      shortest.set(group, height);
    }
    return height;
  };
  // A label drawn as words of one size, each within its height of the next on
  // its baseline with no run beside it set between them (as a mark is), is
  // taken as one run: its words, left to right. Words of its size further
  // along its line make it a line of text, so each word stands alone.
  const labels = new Map<PdfTextItem, PdfTextItem[]>();
  const labelOf = (run: PdfTextItem): PdfTextItem[] => {
    const known = labels.get(run);
    if (known) return known;
    const group = groupOf.get(run)!;
    const reach = run.height + ROUNDING;
    const ofSize = (other: PdfTextItem) => Math.abs(other.height - run.height) <= ROUNDING;
    const nothingBetween = (first: PdfTextItem, second: PdfTextItem) => {
      const [from, to] = [first.x + first.width - ROUNDING, second.x + ROUNDING];
      return groupsNear(run).every((near) => across(near, from, to)
        .every((other) => other.x < from || other.x + other.width > to
          || verticalOverlap(other, run) <= 0));
    };
    const before = (word: PdfTextItem) => across(group, word.x - reach, word.x)
      .find((other) => other.x < word.x && ofSize(other) && nothingBetween(other, word));
    const after = (word: PdfTextItem) => across(group, word.x, word.x + word.width + reach)
      .find((other) => other.x > word.x && ofSize(other) && nothingBetween(word, other));
    const label = [run];
    for (let word = before(run); word; word = before(word)) label.unshift(word);
    for (let word = after(run); word; word = after(word)) label.push(word);
    const words = new Set(label);
    const inLine = label.length > 1 && group.some((other) => !words.has(other) && ofSize(other));
    labels.set(run, inLine ? [run] : label);
    // Its words at its height and baselines walk to the same words when each
    // word's neighbours are the label's, so take the same result.
    const same = (word: PdfTextItem) => word.y === run.y && word.height === run.height
      && word.baselineShare === run.baselineShare;
    if (label.length > 1 && label.every((word, index) => (
      same(word) && before(word) === label[index - 1] && after(word) === label[index + 1]))) {
      for (const word of label) if (!labels.has(word)) labels.set(word, inLine ? [word] : label);
    }
    return labels.get(run)!;
  };
  // The text of a cap's own line: its widest run outside the cap's label.
  // Per label and line, as the label's words share them.
  const textBeside = new Map<PdfTextItem[], Map<PdfTextItem[], PdfTextItem | undefined>>();
  const lineText = (own: PdfTextItem[], run: PdfTextItem) => {
    const label = labelOf(run);
    if (label.length === 1) return widestOther(own, run);
    let byLine = textBeside.get(label);
    if (!byLine) textBeside.set(label, byLine = new Map());
    if (!byLine.has(own)) {
      const words = new Set(label);
      const rest = own.filter((other) => !words.has(other));
      byLine.set(own, rest.length > 0 ? widest(rest) : undefined);
    }
    return byLine.get(own);
  };

  // A drop cap begins its line, with nothing level with it to its left on any
  // line but another cap (an opening quote), and is taller than that line's
  // text. It opens the topmost line of shorter text above its own that starts
  // past its start (a first line may be kerned into it) and whose runs its top
  // reaches, as the top order reads it before them by the boxes as drawn.
  // A line that starts at or before it means it is not a cap, unless it lies
  // above the line it opens, its baseline above that line's text, as the end
  // of the paragraph before may. A line whose baseline is below its own line's
  // text top, as a cell centered beside it is, is not above it, unless that
  // line lies over its own, not beside it as such a cell or a mark does, as
  // lines set tighter than their size or over a larger value do.
  // Its own line is the nearest whose baseline is within its box or whose text
  // its baseline passes through, as a cap set in another font may sit slightly
  // off it. Baselines that start farther along, such as a superscript's, do not
  // count.
  // A run that may be a drop cap, as above, and its own line, when so.
  const capLine = cachedPerRun((run): PdfTextItem[] | undefined => {
    const base = baselineOf(run)!;
    const nearby = groupsNear(run);
    // Its own line and one above it.
    if (nearby.length < 2) return undefined;
    let own: PdfTextItem[] | undefined;
    let ownBaseline = 0;
    for (const group of nearby) {
      const first = firstOther(group, run);
      if (!first) continue;
      const baseline = baselineOf(first)!;
      const text = widestOther(group, run);
      const sitsOn = (run.y < baseline && baseline <= run.y + run.height)
        || (text.y < base && base <= text.y + text.height);
      if (sitsOn && (!own || Math.abs(baseline - base) < Math.abs(ownBaseline - base))) {
        own = group;
        ownBaseline = baseline;
      }
    }
    // Its own line's text is another run on that line, so one there must be shorter.
    if (!own || shortestOf(own) >= run.height) return undefined;
    const ownText = lineText(own, run);
    if (!ownText || ownText.height >= run.height) return undefined;
    const start = labelOf(run)[0]!.x;
    for (const group of nearby) {
      for (const other of byXOf(group)) {
        if (other.x >= start) break;
        if (other !== run && (group === own || level(other, run)) && !opensGroup(other)) return undefined;
      }
    }
    return own;
  });
  const opensGroup = cachedPerRun((run): PdfTextItem[] | undefined => {
    const own = capLine(run);
    if (!own) return undefined;
    const nearby = groupsNear(run);
    const ownBaseline = baselineOf(firstOther(own, run)!)!;
    const ownText = lineText(own, run)!;
    // Its top reaches a run when the top order reads it first, by the boxes as drawn.
    const reaches = (group: PdfTextItem[]) => group.some((other) => (
      other !== run && byTop(drawn(run), drawn(other)) < 0));
    // Lines above its own within its box, top to bottom: the topmost it
    // reaches and the lowest baseline of those starting at or before it.
    let reached: PdfTextItem[] | undefined;
    let lowestBefore = Number.NEGATIVE_INFINITY;
    for (const group of nearby) {
      const first = firstOther(group, run);
      const baseline = first ? baselineOf(first)! : run.y;
      if (baseline <= run.y || baseline >= ownBaseline - ROUNDING) continue;
      const text = widestOther(group, run);
      if (leftmostOther(group, run)!.x <= run.x + ROUNDING) {
        if (reached || reaches(group)) return undefined;
        lowestBefore = baseline;
      } else if (!reached && text.height < run.height && reaches(group)
        && (baseline <= ownText.y + ROUNDING || !sideBySide(group, own!))) {
        if (lowestBefore > text.y + ROUNDING) return undefined;
        reached = group;
      }
    }
    return reached;
  });

  // The runs it overlaps vertically that end within its height to its left.
  const setAgainst = cachedPerRun((run) => groupsNear(run).flatMap((group) => (
    across(group, run.x - run.height - ROUNDING, run.x).filter((other) => (
      other !== run && other.x < run.x && verticalOverlap(run, other) > 0
      && run.x - (other.x + other.width) <= run.height)))));
  // Beside: overlapping vertically and at most the other's height apart. One
  // that follows the other is set against it, or against a smaller run after
  // its start on another baseline, such as the mark before it, as a
  // superscript or subscript is set against its word. One before it is too,
  // unless it is raised (its baseline above the other's), as a note number
  // before its word may be spaced from it. It is set apart from the other,
  // level meaning its middle is within the other's box.
  const beside = (run: PdfTextItem, other: PdfTextItem) => {
    const gap = gapBetween(run, other);
    return verticalOverlap(run, other) > 0
      && gap <= other.height
      && (run.x <= other.x
        ? baselineOf(run)! < baselineOf(other)! || other.x - (run.x + run.width) <= run.height
        : run.x - (other.x + other.width) <= run.height
          || setAgainst(run).some((before) => before.x > other.x && before.height < other.height
            && groupOf.get(before) !== groupOf.get(run)))
      && setApart(run, other, level(run, other));
  };
  // Taller runs beside it on another baseline, in the top order. A run beside
  // it lies within its own height of it, so within its baseline's tallest.
  const tallerBeside = cachedPerRun((run) => groupsNear(run)
    .flatMap((group) => {
      if (group === groupOf.get(run)) return [];
      if (group.length === 1) return group[0]!.height > run.height && beside(run, group[0]!) ? group : [];
      const { maxHeight } = rowOf(group);
      if (maxHeight <= run.height) return [];
      const reach = maxHeight + ROUNDING;
      return across(group, run.x - reach, run.x + run.width + reach)
        .filter((other) => other.height > run.height && beside(run, other));
    })
    .sort((a, b) => rank.get(a)! - rank.get(b)!));

  // The run a superscript, subscript or note number is set off: a taller run
  // beside it on another baseline that is neither a drop cap opening another
  // line than the mark's (nor, for a run in a line of text or of words, a run
  // that may be a cap and opens none) nor itself a mark, with no other run on that baseline
  // over or under the mark. A mark level with its anchor is nearer it than any
  // text of the mark's size or larger on its own baseline; one that only meets
  // the anchor's edge has no such text within the anchor's reach. A mark that
  // shares its baseline with other text is smaller than its line's text (none
  // of its size there) and than every run on the anchor's baseline, and
  // reaches past the anchor's top or bottom. Runs level with the mark come
  // first, then those with free space beside it, then the nearest.
  const anchorOf = cachedPerRun((run): PdfTextItem | undefined => {
    const candidates = tallerBeside(run);
    if (candidates.length === 0 || opensGroup(run)) return undefined;
    const own = groupOf.get(run)!;
    // Marks on this baseline are not its text; a taller one is checked, one
    // of its size or smaller is taken as a mark when it sits beside a taller
    // run, as the marks of x² + y² share a baseline.
    const isText = (other: PdfTextItem) => other !== run && !(other.height > run.height
      ? anchorOf(other)
      : tallerBeside(other).length > 0);
    // It shares its baseline only with text within rounding of it, not with
    // text the line tolerance joins to it.
    const base = baselineOf(run)!;
    const alone = !own.some((other) => Math.abs(baselineOf(other)! - base) <= ROUNDING && isText(other));
    // A run beside a word of its size on its baseline is in a line of text, so
    // reads with a run that may be a drop cap only on the line that run opens.
    // So does a run on another line than the cap's own that is set against
    // another run of its line, as words in a line are, such as the line above
    // a cap set low, unless that other run is a mark: beside taller text other
    // than the cap and its line. A run whose own line's text is a mark beside
    // another run is no cap.
    const inText = own.some((other) => other !== run && Math.abs(other.height - run.height) <= ROUNDING
      && Math.abs(baselineOf(other)! - base) <= ROUNDING);
    const capOfOtherLine = (other: PdfTextItem) => {
      const line = capLine(other);
      if (!line) return false;
      const text = widestOther(line, other)!;
      const inWords = line !== own && own.some((next) => next !== run
        && tallerBeside(next).every((taller) => taller === other || groupOf.get(taller) === line)
        && gapBetween(run, next) <= run.height);
      return (inText || inWords) && tallerBeside(text).every((taller) => taller === other);
    };
    // It is the smallest when no text there shares its height.
    let smallest: boolean | undefined;
    const isSmallest = () => (smallest ??= !own.some((other) => other.height === run.height && isText(other)));
    // The nearest text of its size or larger matters only within the furthest
    // an anchor can be: the tallest candidate's height.
    const reach = candidates.reduce((most, other) => Math.max(most, other.height), 0) + ROUNDING;
    let ownGap = Number.POSITIVE_INFINITY;
    for (const other of across(own, run.x - reach, run.x + run.width + reach)) {
      if (other.height >= run.height && isText(other)) ownGap = Math.min(ownGap, gapBetween(run, other));
    }
    let anchor: PdfTextItem | undefined;
    let anchorFree = false;
    for (const other of candidates) {
      if ((level(run, other) ? gapBetween(run, other) >= ownGap : ownGap <= other.height)
        || (opensGroup(other) ? opensGroup(other) !== own : capOfOtherLine(other)) || anchorOf(other)) continue;
      // A mark sits in free space beside its word: no other run on the
      // anchor's baseline lies over or under it beyond rounding.
      let clearance = Number.POSITIVE_INFINITY;
      for (const text of across(groupOf.get(other)!, run.x, run.x + run.width)) {
        if (text !== other) clearance = Math.min(clearance, gapBetween(run, text));
      }
      if (clearance < -ROUNDING) continue;
      if (!alone && !(isSmallest() && rowOf(groupOf.get(other)!).minHeight > run.height
        && reachesPast(run, other))) continue;
      const free = clearance >= 0;
      const better = !anchor || (level(run, other) !== level(run, anchor)
        ? level(run, other)
        : free !== anchorFree ? free : gapBetween(run, other) < gapBetween(run, anchor));
      if (better) {
        anchor = other;
        anchorFree = free;
      }
    }
    return anchor;
  });

  // Lines: each baseline's runs other than marks and drop caps. A baseline
  // joins the line above as cells centered in a row do: both have runs, the
  // text of one lies within the other line, level with one of its runs, or the
  // two texts' tops match as upstream reads one line, or one of its runs is the
  // next word of one on that line, or a cap that reads on that line, and the
  // two sit side by side. It also joins when the two texts are level with each
  // other, each middle within the other's box, and the shorter is beside the
  // other line's text, as a mark set off no word is, unless either text may be
  // a drop cap, as one that opens no line beside the lines kerned into it is.
  type Line = { runs: PdfTextItem[]; groups: PdfTextItem[][]; text: PdfTextItem; top: number; bottom: number };
  const within = (run: PdfTextItem, line: Line) => (
    run.y >= line.top - ROUNDING && run.y + run.height <= line.bottom + ROUNDING
  );
  const centeredIn = (inner: Line, outer: Line) => (
    within(inner.text, outer) && outer.runs.some((run) => level(run, inner.text))
  );
  // The baselines a run reads on: its anchor's, or the line a cap opens.
  const homeOf = (run: PdfTextItem): PdfTextItem[] => {
    const anchor = anchorOf(run);
    return anchor ? homeOf(anchor) : opensGroup(run) ?? groupOf.get(run)!;
  };
  // A run of its size on the line's baselines, level with it and beside it
  // within its height, as the next word of a line set at slightly different
  // heights, or of a justified line, is. A mark or cap there is one only when
  // the run it reads with is on that line or the run's.
  const readsWith = (other: PdfTextItem, line: Line, run: PdfTextItem) => {
    const group = homeOf(other);
    return group === groupOf.get(run) || line.groups.includes(group);
  };
  const nextWord = (run: PdfTextItem, line: Line) => line.groups.some((group) => (
    across(group, run.x - run.height, run.x + run.width + run.height).some((other) => (
      Math.abs(other.height - run.height) <= ROUNDING && gapBetween(run, other) > -ROUNDING
      && level(other, run) && readsWith(other, line, run)))));
  const lines: Line[] = [];
  const lineOfGroup = new Map<PdfTextItem[], Line>();
  // A run that may be a cap and opens no line reads on its own line when that
  // is another baseline's, as for a large number alone on its baseline before
  // a heading set beside it, and the top order reads it first.
  const capReadsOn = (run: PdfTextItem, line: Line) => {
    const own = capLine(run);
    return !!own && lineOfGroup.get(own) === line && own.some((other) => byTop(drawn(run), drawn(other)) < 0);
  };
  const opened = new Set(located.map(opensGroup));
  for (const group of groups) {
    const runs = group.filter((run) => !anchorOf(run) && !opensGroup(run));
    if (runs.length === 0 && !opened.has(group)) continue;
    const text = widest(runs.length ? runs : group);
    const line: Line = { runs, groups: [group], text, top: text.y, bottom: text.y + text.height };
    for (const run of runs) {
      line.top = Math.min(line.top, run.y);
      line.bottom = Math.max(line.bottom, run.y + run.height);
    }
    const last = lines.at(-1);
    const joins = last && ((runs.length > 0 && last.runs.length > 0
      && (centeredIn(line, last) || centeredIn(last, line) || topsMatch(text, last.text)
        || runs.some((run) => nextWord(run, last))
        || runs.some((run) => capReadsOn(run, last)))
      && sideBySide(runs, last.runs))
      || (level(last.text, text) && level(text, last.text) && !capLine(text) && !capLine(last.text)
        && (text.height <= last.text.height
          ? tallerBeside(text).some((other) => lineOfGroup.get(groupOf.get(other)!) === last)
          : tallerBeside(last.text).some((other) => groupOf.get(other) === group))));
    if (joins) {
      last.runs.push(...runs);
      last.groups.push(group);
      if (text.width > last.text.width) last.text = text;
      last.top = Math.min(last.top, line.top);
      last.bottom = Math.max(last.bottom, line.bottom);
    } else {
      lines.push(line);
    }
    lineOfGroup.set(group, lines.at(-1)!);
  }
  const lineOf = (run: PdfTextItem): Line => lineOfGroup.get(homeOf(run))!;
  for (const run of located) if (anchorOf(run) || opensGroup(run)) lineOf(run).runs.push(run);

  // Each line left to right, keeping the top order for runs at one x. A run
  // whose baseline is unknown follows the run before it in the top order.
  const next = new Map<PdfTextItem | undefined, PdfTextItem>();
  topOrder.forEach((run, index) => {
    if (baselineOf(run) === undefined) next.set(topOrder[index - 1], run);
  });
  const ordered: PdfTextItem[] = [];
  const place = (run: PdfTextItem | undefined) => {
    for (let follower = next.get(run); follower; follower = next.get(follower)) ordered.push(follower);
  };
  place(undefined);
  for (const line of lines) {
    for (const run of line.runs.sort((a, b) => a.x - b.x || rank.get(a)! - rank.get(b)!)) {
      ordered.push(run);
      place(run);
    }
  }
  return ordered;
}

// A run of diacritics only is spaced as the run whose letter it marks, as
// Poppler adds it to that letter; `baseOf` gives that run. Its diacritics, or a
// longer run's first with the combining marks after it, as only that one lies
// over the letter, are written at that letter, the run's first when read before
// it and its last when read after it, past spaces at the run's ends: combining
// marks after the letter, and spacing accents on the side they are read.
function joinText(items: PdfTextItem[], baseOf: ReadonlyMap<PdfTextItem, PdfTextItem>): string {
  const parts: string[] = [];
  let prev: PdfTextItem | null = null;
  // Combining marks and spacing accents read before the next run, and after
  // the run in each part.
  let heldMarks = '';
  let heldAccents = '';
  const marksAfter = new Map<number, [string, string]>();
  const partOf = new Map<PdfTextItem, number>();
  for (const run of items) {
    const base = baseOf.get(run);
    const item = base && MARKS_ONLY.test(run.text) ? base : run;
    let text = run.text;
    if (base) {
      const lead = item === base ? text : /^.\p{M}*/u.exec(text)![0];
      const marks = lead.replace(/\P{M}/gu, '');
      const accents = lead.replace(/\p{M}/gu, '');
      const part = partOf.get(base);
      if (part !== undefined) {
        text = text.slice(lead.length);
        const [partMarks, partAccents] = marksAfter.get(part) ?? ['', ''];
        marksAfter.set(part, [partMarks + marks, partAccents + accents]);
      } else if (item === base) {
        text = '';
        heldMarks += marks;
        heldAccents += accents;
      }
    }
    if (item !== base && (heldMarks || heldAccents)) {
      text = text.replace(/^(\s*)(\P{M}?\p{M}*)/u, (_, space: string, letter: string) => space + heldAccents + letter + heldMarks);
      heldMarks = '';
      heldAccents = '';
    }
    partOf.set(run, parts.length);
    if (!prev) {
      parts.push(text);
      prev = item;
      continue;
    }
    const prevEndX = prev.x + prev.width;
    const gap = item.x - prevEndX;
    const lineJump = item.y - prev.y;
    const prevBottom = prev.y + prev.height;
    const itemBottom = item.y + item.height;
    const verticalOverlap = Math.max(0, Math.min(prevBottom, itemBottom) - Math.max(prev.y, item.y));
    const sharesLineBand = verticalOverlap >= Math.max(1, Math.min(prev.height, item.height) * 0.5);
    const lineBreak = !sharesLineBand && lineJump > Math.max(2, Math.min(prev.height, item.height) * 0.6);
    const avgCharWidth = item.width / Math.max(1, item.text.length);
    const needsSpace = lineBreak || gap > Math.max(avgCharWidth * 0.3, 2);
    parts.push(needsSpace ? ` ${text}` : text);
    prev = item;
  }
  for (const [part, [marks, accents]] of marksAfter) {
    parts[part] = parts[part]!.replace(/\s*$/u, (space) => marks + accents + space);
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function regionArea(region: LayoutRegion): number {
  return Math.max(1, (region.bbox[2] - region.bbox[0]) * (region.bbox[3] - region.bbox[1]));
}

function regionScore(region: LayoutRegion): number {
  return Number.isFinite(region.confidence) ? Number(region.confidence) : 0;
}

export interface RegionTextBlock {
  region: LayoutRegion;
  text: string;
  items: PdfTextItem[];
  sourceOrder: number;
}

export function mergeTextWithRegions(regions: LayoutRegion[], textItems: PdfTextItem[]): RegionTextBlock[] {
  const sourceIndex = new Map<PdfTextItem, number>();
  for (let i = 0; i < textItems.length; i += 1) {
    sourceIndex.set(textItems[i]!, i);
  }

  const chunkSourceOrder = (items: PdfTextItem[]): number => {
    let min = Number.POSITIVE_INFINITY;
    for (const item of items) {
      const index = sourceIndex.get(item);
      if (typeof index === 'number' && index < min) min = index;
    }
    return Number.isFinite(min) ? min : Number.MAX_SAFE_INTEGER;
  };

  const indexedRegions = regions.map((region, index) => ({ region, index }));
  const assignableRegions = indexedRegions.filter(({ region }) => TEXT_ASSIGNABLE_LABELS.has(region.label));
  const graphicRegions = indexedRegions.filter(({ region }) => NON_TEXT_REGION_LABELS.has(region.label));
  const assignedByRegion = new Map<number, PdfTextItem[]>();

  for (const item of textItems) {
    // Text-like regions keep priority, so captions and prose that overlap a
    // graphic stay in their own blocks. Remaining text inside a table, chart,
    // image or seal belongs to that graphic block.
    let candidates = assignableRegions.filter(({ region }) => contains(region, item));
    if (candidates.length === 0) candidates = graphicRegions.filter(({ region }) => contains(region, item));
    if (candidates.length === 0) continue;

    candidates.sort((a, b) => {
      const scoreDelta = regionScore(b.region) - regionScore(a.region);
      if (Math.abs(scoreDelta) > 1e-6) return scoreDelta;
      return regionArea(a.region) - regionArea(b.region);
    });

    const winner = candidates[0];
    const list = assignedByRegion.get(winner.index) ?? [];
    list.push(item);
    assignedByRegion.set(winner.index, list);
  }

  const out: RegionTextBlock[] = [];

  for (const [regionIndex, assignedItems] of assignedByRegion.entries()) {
    const region = regions[regionIndex];
    if (!region) continue;
    if (assignedItems.length === 0) continue;
    const { ordered, baseOf } = sortReadingOrder(assignedItems);
    const text = joinText(ordered, baseOf);
    if (!text) continue;

    out.push({
      region,
      text,
      items: ordered,
      sourceOrder: chunkSourceOrder(ordered),
    });
  }

  for (const { region } of graphicRegions) {
    if (out.some((block) => block.region === region)) continue;
    out.push({
      region,
      text: '',
      items: [],
      sourceOrder: Number.MAX_SAFE_INTEGER,
    });
  }

  out.sort((a, b) => {
    if (a.sourceOrder !== b.sourceOrder) return a.sourceOrder - b.sourceOrder;
    const ay = a.region.bbox[1];
    const by = b.region.bbox[1];
    if (Math.abs(ay - by) <= 2) return a.region.bbox[0] - b.region.bbox[0];
    return ay - by;
  });

  return out;
}
