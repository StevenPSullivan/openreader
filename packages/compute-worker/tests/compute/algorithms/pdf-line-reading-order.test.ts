import { describe, expect, test, vi } from 'vitest';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import { mergeTextWithRegions, type LayoutRegion } from '../../../src/inference/pdf/document-layout';
import { normalizeTextItemsForLayout } from '../../../src/inference/pdf/normalize-text';

type Run = [text: string, size: number, rise?: number, width?: number];

// Runs set left to right from x on one PDF baseline, as pdf.js reports them.
function line(x: number, baseline: number, ...runs: Run[]) {
  return runs.map(([str, size, rise = 0, width = str.length * size * 0.5]) => {
    const item = { str, transform: [size, 0, 0, size, x, baseline + rise], width, fontName: 'f' };
    x += width;
    return item as unknown as TextItem;
  });
}

// Places runs on a US Letter page the way the parser does at its 1.5 render scale.
function readAtRenderScale(lines: TextItem[][], label: LayoutRegion['label'] = 'text') {
  const scale = 1.5;
  const items = normalizeTextItemsForLayout(lines.flat(), { height: 792, transform: [1, 0, 0, -1, 0, 792] }, {
    f: { ascent: 0.905, descent: -0.212 },
    // A font with only a descent, so 70% of its height sits above the baseline.
    low: { descent: -0.3 },
    // A font without metrics, so its full height sits above the baseline.
    tall: {},
    huge: { ascent: 1e308 },
    // One that places its run but not at the render scale.
    vast: { ascent: 1.1e307 },
  }).map((item) => ({
    ...item,
    x: item.x * scale,
    y: item.y * scale,
    width: item.width * scale,
    height: item.height * scale,
  }));
  return mergeTextWithRegions([{ bbox: [0, 0, 612 * scale, 792 * scale], label }], items);
}

const inFont = (fontName: string, items: TextItem[]) => items.map((item) => ({ ...item, fontName }) as TextItem);
const runOrder = (lines: TextItem[][]) => readAtRenderScale(lines)[0]!.items.map((item) => item.text);
// Both runs are read, the first before the second.
const expectBefore = (order: string[], first: string, second: string) => {
  expect(order).toEqual(expect.arrayContaining([first, second]));
  expect(order.indexOf(first)).toBeLessThan(order.indexOf(second));
};

describe('PDF line reading order', () => {
  test('reads a smaller citation in place on its line', () => {
    const merged = readAtRenderScale([
      line(72, 686, ['Sentence one ', 12], ['(Smith 2020.)', 8], [' Sentence two.', 12]),
      line(72, 672, ['The next line follows.', 12]),
    ]);
    expect(merged.map((block) => block.text)).toEqual(['Sentence one (Smith 2020.) Sentence two. The next line follows.']);

    // Body and citation fonts with different ascents still share the baseline.
    const [one, citation, two] = line(72, 686, ['Sentence one ', 13], ['(Smith 2020.)', 8], [' Sentence two.', 13]);
    expect(runOrder([inFont('low', [one!, two!]), [citation!]])).toEqual(['Sentence one ', '(Smith 2020.)', ' Sentence two.']);

    // A citation just under where the line above ends is not that line's marker.
    expect(runOrder([inFont('tall', [
      ...line(72, 768.76, ['First line ends here', 12.99, 0, 86.7]), ...line(72, 756.28, ['Second line', 12.99, 0, 79.9]),
      ...line(156.2, 756.28, ['(cite)', 8.72, 0, 27.8]), ...line(184.8, 756.28, ['ends.', 12.99, 0, 33.5]),
    ])])).toEqual(['First line ends here', 'Second line', '(cite)', 'ends.']);

    // A label and a slightly smaller value whose font puts its top higher.
    const [label, value] = line(72, 600, ['Pressure ', 24], ['50 psi', 23.5]);
    expect(runOrder([[label!], inFont('tall', [value!])])).toEqual(['Pressure ', '50 psi']);

    // A citation at half the body size.
    expect(runOrder([line(57, 639, ['The survey was repeated ', 12], ['(Station log, 2025.)', 6], [' Staff confirmed it.', 12])]))
      .toEqual(['The survey was repeated ', '(Station log, 2025.)', ' Staff confirmed it.']);
    // A word on a baseline up to 1.3 pt off its line's, as one in another font may be.
    for (const shift of [1, -1.3]) {
      expect(runOrder([
        line(72, 700, ['The value of', 12, 0, 66]), line(141, 700 + shift, ['x', 12, 0, 6]),
        line(150, 700, ['is computed from the mean.', 12, 0, 140]), line(72, 686, ['The next line follows here.', 12, 0, 150]),
      ])).toEqual(['The value of', 'x', 'is computed from the mean.', 'The next line follows here.']);
    }
    // Words of one line set up to 2 pt above or below one another, as some PDFs place each word.
    const words = ['The', 'gauge', 'was', 'set', 'to', 'forty', 'before', 'noon.'];
    let x = 72;
    const scattered = words.map((word, index) => {
      const run = line(x, 700 + [0, 1.6, -0.4, 2, -1.8, 0.6, -2, 1][index]!, [word, 12, 0, word.length * 6]);
      x += word.length * 6 + 3;
      return run;
    });
    expect(runOrder([...scattered, line(72, 686, ['The next line follows here.', 12, 0, 150])]))
      .toEqual([...words, 'The next line follows here.']);
    // One word 4 pt above the rest.
    expect(runOrder([
      line(72, 700, ['Set the gauge', 12, 0, 78]), line(153, 704, ['before', 12, 0, 36]),
      line(192, 700, ['the test.', 12, 0, 54]), line(72, 686, ['The next line follows here.', 12, 0, 150]),
    ])).toEqual(['Set the gauge', 'before', 'the test.', 'The next line follows here.']);
    // Two words 1.4 pt above a justified line, whose words are spaced up to their height apart.
    expect(runOrder([
      line(72, 533, ['use of powerful', 12, 0, 87.6]), line(169.36, 534.38, ['One', 12, 0, 23.88]),
      line(202.6, 534.38, ['Word', 12, 0, 30.49]), line(242.4, 533, ['substitutes for today’s', 12, 0, 120]),
      line(72, 519, ['rambling multi-word phrases', 12, 0, 160]),
    ])).toEqual(['use of powerful', 'One', 'Word', 'substitutes for today’s', 'rambling multi-word phrases']);
    // Words each 2 pt above the one before, the first beside only the second.
    expect(runOrder([
      line(72, 700, ['Prices', 12, 0, 36]), line(111, 702, ['kept', 12, 0, 24]), line(138, 704, ['rising.', 12, 0, 42]),
    ])).toEqual(['Prices', 'kept', 'rising.']);
  });

  test('reads a larger value in place, row by row, in text and table regions', () => {
    const row = (baseline: number, cells: string[]) => cells.flatMap((cell, column) => (
      line([72, 172, 292, 372][column]!, baseline, [cell, column === 3 ? 15 : 11])
    ));
    for (const label of ['text', 'table'] as const) {
      const merged = readAtRenderScale([
        row(690, ['Alder', '38 degrees', 'Left', '40 psi']),
        row(662, ['Birch', '41 degrees', 'Right', '45 psi']),
      ], label);
      expect(merged.map((block) => block.text)).toEqual(['Alder 38 degrees Left 40 psi Birch 41 degrees Right 45 psi']);
    }

    // A larger value on the next row whose top is level with this row's.
    expect(readAtRenderScale([
      line(72, 513, ['Alder', 11]), line(200, 513, ['North', 12]),
      line(130, 500, ['50', 24]), line(200, 500, ['South', 12]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Alder', 'North', '50', 'South']);

    // A mixed-size upper row, and a lower-row value whose top matches two of its
    // cells. The value's box reaches into the upper row, as a run spanning two
    // lines does, so nothing moves across it; each row still reads in order.
    const reachingValue = readAtRenderScale([
      line(72, 513, ['Alder', 12]), line(192, 513, ['North', 10]), line(312, 513, ['Active', 12]),
      line(72, 501, ['Birch', 12]), line(230, 501, ['50', 24]), line(312, 501, ['Closed', 12]),
    ], 'table')[0]!.items.map((item) => item.text);
    expect(reachingValue.slice(0, 3)).toEqual(['Alder', 'North', 'Active']);
    expect(reachingValue.slice(3)).toEqual(['Birch', '50', 'Closed']);

    // So do rows on an 11 pt pitch, where the top order puts that value inside
    // the upper row.
    const tight = readAtRenderScale([
      line(72, 513, ['Alder', 12]), line(192, 513, ['North', 10]), line(312, 513, ['Active', 12]),
      line(72, 502, ['Birch', 12]), line(230, 502, ['50', 24]), line(312, 502, ['Closed', 12]),
    ], 'table')[0]!.items.map((item) => item.text);
    expect(tight).toEqual(['Alder', 'North', 'Active', 'Birch', '50', 'Closed']);

    // A large cell above a smaller one in its column does not make that cell a marker.
    const tableOf = (lines: TextItem[][]) => readAtRenderScale(lines, 'table')[0]!.items.map((item) => item.text);
    expect(tableOf([inFont('low', [
      ...line(72, 501.43, ['Label one', 7.89, 0, 53.4]), ...line(298.9, 501.43, ['BIG', 16.45, 0, 59.8]),
      ...line(72, 489.63, ['Label two', 7.89, 0, 31.2]), ...line(298.9, 489.63, ['Value', 13.22, 0, 54.1]),
    ])])).toEqual(['Label one', 'BIG', 'Label two', 'Value']);

    // A word followed by a subscript is not a marker, so the unit before it still moves.
    expect(tableOf([inFont('low', [
      ...line(72, 512.47, ['Value', 9.33, 0, 103.8]), ...line(178.2, 512.47, ['unit', 5.64, 0, 18]),
      ...line(196.5, 512.47, ['Word', 9.33, 0, 74.7]), ...line(271.5, 509.52, ['sub', 4.91, 0, 2.9]),
    ])])).toEqual(['Value', 'unit', 'Word', 'sub']);

    // Larger headings above rows of smaller labels and values.
    expect(readAtRenderScale([
      line(72, 640, ['Station heading', 15]), line(232, 640, ['Pressure heading', 15]),
      line(72, 620, ['Alder', 10]), line(232, 620, ['40 psi', 12]),
      line(72, 604, ['Birch', 10]), line(232, 604, ['45 psi', 12]),
    ], 'table')[0]!.items.map((item) => item.text))
      .toEqual(['Station heading', 'Pressure heading', 'Alder', '40 psi', 'Birch', '45 psi']);

    // Larger lower-row cells whose boxes reach into a smaller upper row.
    const reaching = readAtRenderScale([
      line(72, 513, ['Alder', 8]), line(192, 513, ['North', 8]), line(312, 513, ['Active', 8]),
      line(72, 501, ['Birch', 18]), line(230, 501, ['50', 20]), line(312, 501, ['Closed', 18]),
    ], 'table')[0]!.items.map((item) => item.text);
    expect(reaching).toEqual(['Alder', 'North', 'Active', 'Birch', '50', 'Closed']);
  });

  test('keeps adjacent lines apart', () => {
    expect(runOrder([
      line(100, 580, ['Solid leading one.', 12]),
      line(72, 568, ['Solid leading two.', 12]),
      line(100, 541, ['A small note 11 pt above.', 8]),
      line(72, 530, ['A larger line.', 16]),
      line(60, 523, ['A small note 7 pt below.', 8]),
    ])).toEqual(['Solid leading one.', 'Solid leading two.', 'A small note 11 pt above.', 'A larger line.', 'A small note 7 pt below.']);

    // A chart value over three times its label's size, with the label 9 pt below.
    expect(runOrder([line(100, 400, ['40%', 24]), line(90, 391, ['Growth', 8])])).toEqual(['40%', 'Growth']);
    // A small line below a larger one that starts well to its left is not a
    // note number before it: only a raised one may be spaced from its word.
    expect(runOrder([line(100, 508, ['A', 24]), line(72, 500, ['B', 10])])).toEqual(['A', 'B']);
    // Labels side by side on their own baselines, neither centered on one
    // another nor set against each other, read top to bottom.
    for (const x of [155, 165]) {
      expect(runOrder([line(x, 609, ['Upper.', 12, 0, 36]), line(80, 600, ['Lower.', 20, 0, 60])]))
        .toEqual(['Upper.', 'Lower.']);
    }
    // So do labels of one size spaced more than their height apart.
    expect(runOrder([line(125, 604, ['Upper.', 12, 0, 36]), line(72, 600, ['Lower.', 12, 0, 36])])).toEqual(['Upper.', 'Lower.']);
    // And those beside each other but more than half their height apart.
    expect(runOrder([line(110, 609, ['Upper.', 12, 0, 36]), line(72, 600, ['Lower.', 12, 0, 36])])).toEqual(['Upper.', 'Lower.']);
    // Within half their height and a word space apart, they read as one line.
    expect(runOrder([line(110.4, 604, ['Upper.', 12, 0, 36]), line(72, 600, ['Lower.', 12, 0, 36])])).toEqual(['Lower.', 'Upper.']);

    // A large run at the right reaching into the line above reads on its own
    // baseline, the second line, after the first line.
    expect(runOrder([
      line(72, 600, ['First line text', 12]),
      line(450, 586, ['27', 27.5]),
      line(72, 586, ['Second ', 12], ['line.', 12]),
    ])).toEqual(['First line text', 'Second ', 'line.', '27']);
    // The same when the second line starts with a larger value, whose top is higher.
    expect(runOrder([inFont('tall', [
      ...line(72, 701.21, ['First', 11.61, 0, 45.8]), ...line(507, 691.42, ['27', 21.28, 0, 24.6]),
      ...line(72, 691.42, ['40 psi', 15.64, 0, 43.3]), ...line(117.6, 691.42, ['then', 11.61, 0, 72.3]),
    ])])).toEqual(['First', '40 psi', 'then', '27']);
    // A large number alone on its baseline reads before a heading set beside
    // it whose baseline is higher and top lower, as the top order reads them.
    for (const x of [112, 136]) {
      expect(runOrder([line(72, 600, ['40', 24, 0, 24]), line(x, 612.48, ['Heading', 8, 0, 32])])).toEqual(['40', 'Heading']);
    }
    // A line whose top is higher than the large run's reads first, as there.
    expect(runOrder([line(72, 600, ['Report', 30, 0, 100]), line(300, 623, ['June 2024', 9, 0, 40])])).toEqual(['June 2024', 'Report']);
  });

  test('keeps raised and lowered markers from linking lines', () => {
    // A subscript and the next line's smaller superscript on one baseline.
    expect(runOrder([
      line(72, 600, ['Hydrogen is H', 12], ['2', 8, -4]),
      line(72, 590, ['Volume is m', 12], ['3', 6, 6]),
    ])).toEqual(['Hydrogen is H', '2', 'Volume is m', '3']);
    // On 12 pt leading the two markers sort next to each other; neither moves the other.
    const adjacent = runOrder([
      line(72, 600, ['Hydrogen is H', 12], ['2', 8, -4]),
      line(72, 588, ['Volume is m', 12], ['3', 6, 8]),
    ]);
    expect(adjacent).toEqual(['Hydrogen is H', '2', 'Volume is m', '3']);
    // A lower row's superscript raised onto the upper row's baseline stays with its word.
    const raised = readAtRenderScale([
      line(72, 515.7, ['Alpha', 8]), line(296, 515.7, ['Gamma', 8]),
      line(72, 509.15, ['Delta', 10]), line(97, 515.63, ['2', 5.3]),
    ], 'table')[0]!.items.map((item) => item.text);
    expect(raised).toEqual(['Alpha', 'Gamma', 'Delta', '2']);
    // A raised note number a word space before its text, on the upper row's baseline.
    const note = readAtRenderScale([
      line(72, 600, ['Upper', 10, 0, 40]), line(200, 600, ['Limit', 10, 0, 30]),
      line(150, 600, ['1', 6, 0, 3]), line(156.7, 594, ['Estimated only', 10, 0, 70]),
    ], 'table')[0]!.items.map((item) => item.text);
    expect(note).toEqual(['Upper', 'Limit', '1', 'Estimated only']);
    // And one set two thirds of an em before its text.
    expect(readAtRenderScale([
      line(72, 513, ['Alder', 10]), line(230, 513, ['Limit', 10]),
      line(150, 513, ['1', 6, 0, 3.6]), line(160.3, 504, ['Estimated only', 10]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Alder', 'Limit', '1', 'Estimated only']);
    // A superscript raised so far that its box clears the lower row's text and
    // sits in the upper row's band, drawn over the end of that row's first
    // cell, reads after that row; neither row breaks up.
    const near = readAtRenderScale([inFont('low', [
      ...line(72, 504.62, ['Upper one', 8.5, 0, 91.4]), ...line(166.2, 504.62, ['Upper two', 8.5, 0, 92.2]),
      ...line(72, 493.32, ['Lower one', 8.5, 0, 41.5]), ...line(115.6, 493.32, ['Lower two', 8.5, 0, 43.9]),
      ...line(159.2, 502.35, ['sup', 4.52, 0, 2.7]), ...line(164, 493.32, ['Lower three', 8.5, 0, 32.4]),
    ])], 'table')[0]!.items.map((item) => item.text);
    expect(near).toEqual(['Upper one', 'Upper two', 'sup', 'Lower one', 'Lower two', 'Lower three']);
    // A superscript on another line's subscript baseline does not move past it.
    const onSubscript = readAtRenderScale([inFont('tall', [
      ...line(140, 547.71, ['Row three', 8.63, 0, 91.5]), ...line(231.7, 545.29, ['sub', 6.15, 0, 7.4]),
      ...line(72, 534.9, ['Row four', 8.63, 0, 33.4]), ...line(106.1, 545.29, ['sup', 4.54, 0, 5.4]),
      ...line(113.8, 534.9, ['rest', 8.63, 0, 69.9]),
    ])], 'table')[0]!.items.map((item) => item.text);
    expectBefore(onSubscript, 'sub', 'sup');
    // The same pair in a table whose other cells share the subscript's size.
    const inTable = readAtRenderScale([
      line(300, 640, ['Laboratory sample values', 8]), line(300, 628, ['Measured at the north station', 8]),
      line(72, 600, ['Hydrogen is H', 12], ['2', 8, -4]),
      line(72, 588, ['Volume is m', 12], ['3', 6, 8]),
    ], 'table')[0]!.items.map((item) => item.text);
    expect(inTable).toEqual(['Laboratory sample values', 'Measured at the north station', 'Hydrogen is H', '2', 'Volume is m', '3']);
    // A small cell alone on its row, just clear of a larger cell beside it on
    // the next row, is not its mark.
    expect(readAtRenderScale([
      line(100, 600, ['Note', 8, 0, 16]),
      line(72, 584, ['Alder', 8, 0, 20]), line(120, 584, ['40', 16, 0, 16]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Note', 'Alder', '40']);
    // A lowered marker and the next row's raised one on nearly one baseline,
    // side by side, beside a larger cell starting that row: each stays with its cell.
    expect(readAtRenderScale([
      line(72, 600, ['Upstream A', 9.4, 0, 22.4]), line(124.1, 599.8, ['Open', 10.6, 0, 34]), line(158.3, 598.3, ['1', 5.7, 0, 3.1]),
      line(72, 590.6, ['40 kPa', 14.2, 0, 88.1]), line(161.5, 598.4, ['2', 4.8, 0, 2.6]),
      line(189.1, 589.8, ['Normal', 9.4, 0, 51]), line(273, 589.8, ['Steady', 9.4, 0, 53.4]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Upstream A', 'Open', '1', '40 kPa', '2', 'Normal', 'Steady']);
    // A value just after a taller label starting the next row, set against
    // smaller text of its own row, stays in its row, also when that text is
    // beside a larger value of the label's row or a little off the value's baseline.
    expect(readAtRenderScale([
      line(88.6, 512.28, ['40 kPa', 10.27, 0, 27.23]), line(119.56, 512.2, ['Open', 9.55, 0, 22]),
      line(157.58, 511.95, ['Hourly', 9.55, 0, 31.68]),
      line(72, 500, ['B', 15.94, 0, 15.15]), line(135.07, 500, ['60 kPa', 10.56, 0, 31.68]), line(183.68, 500, ['Closed', 10.56, 0, 31.68]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['40 kPa', 'Open', 'Hourly', 'B', '60 kPa', 'Closed']);
    expect(readAtRenderScale([
      line(103.78, 515.26, ['40 kPa', 16.05, 0, 56.06]), line(165.45, 514.18, ['Open', 11.69, 0, 44.99]),
      line(221.95, 514.49, ['Hourly', 12.69, 0, 38.06]),
      line(72, 500, ['B', 22.51, 0, 19.34]), line(212.53, 500, ['60 kPa', 16.05, 0, 48.16]), line(287.18, 500, ['Closed', 12.69, 0, 38.06]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['40 kPa', 'Open', 'Hourly', 'B', '60 kPa', 'Closed']);
    // The same with the label drawn as two words, under a row starting at the margin.
    expect(readAtRenderScale([
      line(72, 512.5, ['A', 10, 0, 7]), line(130, 512.2, ['40 kPa', 10.3, 0, 27.2]), line(161, 512.4, ['Open', 9.5, 0, 22]),
      line(200, 512.3, ['Hourly', 9.5, 0, 31.7]),
      line(72, 500, ['Row', 20, 0, 36]), line(113, 500, ['B', 20, 0, 13]), line(200, 500, ['60 kPa', 10.5, 0, 31.7]),
      line(250, 500, ['Closed', 10.5, 0, 31.7]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['A', '40 kPa', 'Open', 'Hourly', 'Row', 'B', '60 kPa', 'Closed']);
    // Also above a row whose short entry falls between the label's words.
    expect(readAtRenderScale([
      line(72, 512.5, ['A', 10, 0, 7]), line(130, 512.2, ['40 kPa', 10.3, 0, 27.2]), line(161, 512.4, ['Open', 9.5, 0, 22]),
      line(200, 512.3, ['Hourly', 9.5, 0, 31.7]),
      line(72, 500, ['Row', 20, 0, 30]), line(113, 500, ['B', 20, 0, 13]), line(200, 500, ['60 kPa', 10.5, 0, 31.7]),
      line(250, 500, ['Closed', 10.5, 0, 31.7]),
      line(104, 484, ['9', 10.5]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['A', '40 kPa', 'Open', 'Hourly', 'Row', 'B', '60 kPa', 'Closed', '9']);
    // Cells of one size more than their height apart are not one label.
    expect(readAtRenderScale([
      line(96.4, 513.26, ['40 kPa', 16.45, 0, 39.24]), line(139.74, 513.11, ['Open', 16.25, 0, 61.5]),
      line(231.36, 512.8, ['Hourly', 16.25, 0, 37.01]),
      line(72, 500, ['B', 16.1, 0, 14.81]), line(90.66, 500, ['60 kPa', 12.34, 0, 37.01]), line(134.01, 500, ['Closed', 12.34, 0, 37.01]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['40 kPa', 'Open', 'Hourly', 'B', '60 kPa', 'Closed']);

    const cases = [
      // A subscript above the next line's superscript on solid leading.
      [line(72, 500, ['Water is H', 12], ['2', 8, -3.5], ['O here.', 12]), line(72, 488, ['Area is m', 12], ['2', 8, 4.75], [' too.', 12])],
      // On 10 pt leading a high superscript sits just under the line above.
      [line(72, 500, ['Water is H', 12], ['2', 6, -1], ['O here.', 12]), line(72, 490, ['Area is m', 12], ['2', 6, 6], [' too.', 12])],
    ];
    for (const lines of cases) {
      expect(runOrder(lines)).toEqual(['Water is H', '2', 'O here.', 'Area is m', '2', ' too.']);
    }
  });

  test('reads superscripts, subscripts and note numbers with their word', () => {
    // A subscript and a superscript in running text.
    expect(runOrder([
      line(72, 600, ['Water is H', 12], ['2', 8, -3], ['O at room temperature.', 12]),
      line(72, 584, ['The area is 4 m', 12], ['2', 8, 4], [' in all.', 12]),
    ])).toEqual(['Water is H', '2', 'O at room temperature.', 'The area is 4 m', '2', ' in all.']);
    // A subscript set wholly below its word's baseline, in the word's descent.
    expect(runOrder([
      inFont('low', line(72, 600, ['Water is H', 12], ['2', 6, -6], ['O at room temperature.', 12])),
    ])).toEqual(['Water is H', '2', 'O at room temperature.']);
    // A superscript kerned within rounding into the runs on both sides.
    expect(runOrder([
      line(72, 600, ['m', 12, 0, 10]), line(81.6, 600, ['2', 8, 6, 4.45]), line(85.65, 600, ['s', 12, 0, 6]),
    ])).toEqual(['m', '2', 's']);
    // A note number before its word, and a footnote mark after a sentence.
    expect(runOrder([
      line(72, 600, ['See the note.', 12], ['3', 7, 4.5]),
      line(72, 584, ['4', 7, 4.5], ['Notes follow here.', 12]),
    ])).toEqual(['See the note.', '3', '4', 'Notes follow here.']);
    // A superscript on a large table value, larger than the row's other text.
    expect(readAtRenderScale([
      line(72, 600, ['Area', 10]), line(200, 600, ['50', 24], ['2', 16, 8]), line(320, 600, ['Closed', 10]),
      line(72, 570, ['Next', 10]), line(200, 570, ['12', 10]), line(320, 570, ['Open', 10]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Area', '50', '2', 'Closed', 'Next', '12', 'Open']);
    // A superscript later on the line does not hold back a larger value before it.
    expect(runOrder([
      line(72, 600, ['Set the gauge to ', 12], ['40 psi', 16], [' for each m', 12], ['2', 8, 4]),
    ])).toEqual(['Set the gauge to ', '40 psi', ' for each m', '2']);
    // Superscripts of one size on one baseline, each with its letter.
    expect(runOrder([
      line(72, 612, ['Energy is mc', 10, 0, 70], ['2', 6, 5], [' for mass m.', 10, 0, 70]),
      line(72, 600, ['so x', 10, 0, 25], ['2', 6, 5], [' + y', 10, 0, 25], ['2', 6, 5], [' = z', 10, 0, 25], ['2', 6, 5]),
      line(72, 588, ['The next line runs on.', 10]),
    ])).toEqual(['Energy is mc', '2', ' for mass m.', 'so x', '2', ' + y', '2', ' = z', '2', 'The next line runs on.']);
  });

  test('reads cells centered in a row with that row', () => {
    // A 14 pt value centered on a 10 pt label sits 1.4 pt lower.
    expect(readAtRenderScale([
      line(72, 600, ['Pressure', 10]), line(200, 598.62, ['40 psi', 14]),
      line(72, 580, ['Flow', 10]), line(200, 578.62, ['12 l/s', 14]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Pressure', '40 psi', 'Flow', '12 l/s']);
    // Cells of one size whose baselines are up to 1.3 pt apart, as cells placed
    // one by one may be, and a cell in another font centered on its row.
    const rows = (pitch: number, size: number, offset: number, font = 'f') => [['Alder', 'North', 'Active'], ['Birch', 'South', 'Closed']]
      .flatMap(([first, middle, last], index) => [
        line(72, 600 - pitch * index, [first!, size]), inFont(font, line(192, 600 - pitch * index + offset, [middle!, size])),
        line(312, 600 - pitch * index, [last!, size]),
      ]);
    for (const label of ['table', 'text'] as const) {
      for (const offset of [0.7, -1.3]) {
        expect(readAtRenderScale(rows(14, 10, offset), label)[0]!.items.map((item) => item.text))
          .toEqual(['Alder', 'North', 'Active', 'Birch', 'South', 'Closed']);
      }
    }
    expect(readAtRenderScale(rows(22, 14, 2.05, 'low'), 'table')[0]!.items.map((item) => item.text))
      .toEqual(['Alder', 'North', 'Active', 'Birch', 'South', 'Closed']);
    // A 12 pt cell centered on a 20 pt value, with a wider label on the value's
    // baseline, smaller or larger than the cell.
    for (const labelSize of [6, 10]) {
      expect(readAtRenderScale([
        line(200, 600, ['40', 20, 0, 22.2]), line(247.2, 602.772, ['psi', 12, 0, 18]),
        line(295.2, 600, ['Approved for operation', labelSize, 0, labelSize * 12]),
      ], 'table')[0]!.items.map((item) => item.text)).toEqual(['40', 'psi', 'Approved for operation']);
    }
    // A unit centered on its value and kerned into it, with a wider label on
    // the unit's baseline.
    expect(readAtRenderScale([
      line(72, 600, ['Set point', 20, 0, 90]), line(200, 600, ['40', 20, 0, 22.2]),
      line(221.36, 602.772, ['psi', 12, 0, 18]), line(300, 602.772, ['Approved for operation', 12, 0, 120]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Set point', '40', 'psi', 'Approved for operation']);
    // A unit centered on the row's label and kerned into a much taller value:
    // the unit is level with the value, not the value with the unit.
    expect(readAtRenderScale([
      line(72, 600, ['Set point', 20, 0, 90]), line(200, 600, ['40', 60, 0, 66.6]),
      line(265.8, 602.079, ['psi', 14, 0, 21]), line(320, 602.079, ['Approved for operation', 14, 0, 140]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Set point', '40', 'psi', 'Approved for operation']);
  });

  test('keeps drop caps with their first line', () => {
    const paragraph = (cap: TextItem[], indent: number, leading: number, lines: number) => [
      cap,
      ...['nce the rain ', 'Everyone followed ', 'The shops '].slice(0, lines).map((text, index) => (
        line(indent, 474 - leading * index, [text, 12], ['go on.', 12])
      )),
      line(72, 474 - leading * lines, ['Back at the margin.', 12]),
    ];
    const expected = (lines: number) => [
      ['O', 'nce the rain ', 'Everyone followed ', 'The shops '].slice(0, lines + 1).flatMap((text, index) => (index ? [text, 'go on.'] : [text])),
      'Back at the margin.',
    ].flat();

    // Three lines: the cap's top just above and just below the first line's.
    for (const capSize of [43, 42.8]) {
      expect(runOrder(paragraph(line(72, 446, ['O', capSize]), 72 + capSize * 0.5, 14, 3))).toEqual(expected(3));
    }
    // Two lines at twice the body size, on solid and tighter leading (to below
    // the text's ascent), and a cap wider than each run beside it.
    for (const [leading, width] of [[12, 12], [10.5, 12], [10, 12], [12, 30]] as const) {
      const cap = line(72, 474 - leading, ['O', 24, 0, width]);
      expect(runOrder(paragraph(cap, 72 + width, leading, 2))).toEqual(expected(2));
    }
    // One run beside the cap: the line's two baselines tie, and the first
    // line's higher one wins over the cap's.
    expect(runOrder([
      line(72, 462, ['O', 24]),
      line(84, 474, ['pen the report.', 12]),
      line(83, 462, ['Then review the chart.', 12]),
    ])).toEqual(['O', 'pen the report.', 'Then review the chart.']);
    // A note number beside the cap belongs to the word after it, not the cap.
    expect(runOrder([
      line(72, 462, ['O', 24]),
      line(84, 474, ['pen the report.', 12]),
      line(84, 466.5, ['5', 7]), line(91, 462, ['Then review the chart.', 12]),
    ])).toEqual(['O', 'pen the report.', '5', 'Then review the chart.']);
    // A cap set low still opens the first line beside it while its top reaches
    // that line's.
    expect(runOrder([
      line(72, 678, ['É', 36, 0, 24]), line(98, 700, ['lan rose.', 12, 0, 50]),
      line(98, 686, ['Everyone followed.', 12, 0, 100]), line(98, 672, ['They kept going.', 12, 0, 90]),
    ])).toEqual(['É', 'lan rose.', 'Everyone followed.', 'They kept going.']);
    // A cap whose box reaches the end of the paragraph before, beside a first
    // line kerned into it and later lines tucked under it.
    expect(runOrder([
      line(72, 618, ['the end of the earlier paragraph.', 12, 0, 200]),
      inFont('tall', line(72, 572, ['T', 52, 0, 31])),
      line(100, 600, ['he bell had rung,', 12, 0, 200]), line(103, 586, ['everyone followed', 12, 0, 200]),
      line(100, 572, ['the track down', 12, 0, 200]), line(72, 558, ['to the river.', 12, 0, 200]),
    ])).toEqual(['the end of the earlier paragraph.', 'T', 'he bell had rung,', 'everyone followed', 'the track down', 'to the river.']);
    // An opening quote at the cap's size before it, and a heading above.
    expect(runOrder([
      line(110, 614, ['A Short Heading', 13, 0, 110]),
      line(48.6, 572, ['“', 52, 0, 20.8]), line(72, 572, ['T', 52, 0, 31]),
      line(105, 600, ['he bell had rung,', 12, 0, 200]), line(105, 586, ['everyone followed', 12, 0, 200]),
      line(105, 572, ['the track down', 12, 0, 200]),
    ])).toEqual(['A Short Heading', '“', 'T', 'he bell had rung,', 'everyone followed', 'the track down']);
    // A smaller opening quote before it does not hold the cap off its first line.
    expectBefore(runOrder([
      line(110, 614, ['A Short Heading', 13, 0, 110]),
      line(50, 572, ['“', 40, 0, 16]), line(72, 572, ['T', 52, 0, 31]),
      line(105, 600, ['he bell had rung,', 12, 0, 200]), line(105, 586, ['everyone followed', 12, 0, 200]),
      line(105, 572, ['the track down', 12, 0, 200]),
    ]), 'T', 'he bell had rung,');
    // A letter or number set a little low, its top short of the first line's,
    // opens no line, so reads after it as the top order does.
    for (const [cap, order] of [['O', [1, 0, 2]], ['40', [1, 0, 2]]] as const) {
      const runs = [cap, 'nce the rain fell,', 'everyone ran.'];
      expect(runOrder([
        line(72, 586, [cap, 24.9, 0, 20]), line(94, 600, [runs[1]!, 12, 0, 100]), line(94, 586, [runs[2]!, 12, 0, 80]),
      ])).toEqual(order.map((index) => runs[index]));
    }
    // A number beside a block at the top page edge, its top level with the first
    // line's as drawn, though that line's true top is above the edge.
    expect(runOrder([
      line(72, 771, ['1', 24, 0, 13.2]), line(110, 785, ['Unpack the box and', 12, 0, 100]),
      line(110, 771, ['check every part', 12, 0, 90]),
    ])).toEqual(['1', 'Unpack the box and', 'check every part']);
    // A larger word starting the cap's own line, narrower or wider than the rest.
    for (const rest of ['followed the track.', 'ran.']) {
      expect(runOrder([
        line(72, 686, ['O', 36, 0, 26]), line(100, 700, ['nce the bell had rung,', 12, 0, 120]),
        line(100, 686, ['Everyone', 21, 0, 84]), line(184, 686, [rest, 12, 0, rest.length * 5]),
      ])).toEqual(['O', 'nce the bell had rung,', 'Everyone', rest]);
    }
    // A cap that reaches no line, raised on tight leading or set low on tight
    // leading, keeps the lines kerned into it in order: line one, which it does
    // not open, does not join it, nor are its runs marks of it. Each line's
    // two words are set a narrow space apart.
    const words = (x: number, baseline: number, first: string, second: string) => [
      ...line(x, baseline, [first, 12]), ...line(x + first.length * 6 + 1.5, baseline, [second, 12])];
    for (const [leading, size, shift, width] of [[10, 19, -1.5, 28.5], [11, 24, 1.5, 12]]) {
      expect(runOrder([
        line(72, 474 - leading - shift, ['O', size, 0, width]),
        words(72 + width, 474, 'nce', 'the.'),
        words(72 + width, 474 - leading, 'bell', 'rang'),
        words(72, 474 - leading * 2, 'and', 'all.'),
      ])).toEqual(['nce', 'the.', 'O', 'bell', 'rang', 'and', 'all.']);
    }
    // A cap set low that reaches no line, beside the rest of its word set a
    // little larger than the line, on usual and tight leading: the first line
    // stays whole and in order, the cap after it as the top order reads it.
    for (const [leading, size, drop, rest] of [[12, 21, 3, 15], [11, 22, 1.5, 13.5]]) {
      expect(runOrder([
        line(72, 474 - leading - drop, ['O', size, 0, size * 0.6]),
        line(72 + size * 0.6, 474, ['nce', rest, 0, rest * 1.4], [' the bell rang,', 12, 0, 90]),
        line(72 + size * 0.6, 474 - leading, ['They could hear', 12, 0, 100]),
        line(72, 474 - leading * 2, ['the river.', 12, 0, 60]),
      ])).toEqual(['nce', ' the bell rang,', 'O', 'They could hear', 'the river.']);
    }
    // Letters heading a column of labels of their size, as Q and A do, read
    // on their own lines, though level with or reaching the line above.
    for (const [size, questionLines] of [[19, 1], [15, 3]]) {
      const runs: TextItem[][] = [];
      const order: string[] = [];
      let baseline = 700;
      for (const [label, lines] of [['Q', questionLines], ['A', 2], ['B', 1]] as const) {
        runs.push(line(72, baseline, [label, size, 0, size * 0.6]));
        order.push(label);
        for (let index = 0; index < lines; index += 1) {
          const text = `${label} item, line ${index + 1}`;
          runs.push(line(76 + size * 0.6, baseline, [text, 12, 0, 200]));
          order.push(text);
          baseline -= 12;
        }
      }
      expect(runOrder(runs)).toEqual(order);
    }
    // A quoted block before a large cap, set apart by spacing or by a deeper
    // indent, reads before it, though the cap is level with its last line; so
    // does one above the cap's top at the paragraph's indent and pitch.
    for (const [size, space, deeper] of [[42, 8, 0], [36, 0, 6], [24, 0, 0]]) {
      const indent = 74 + size * 0.6;
      const first = 688 - space;
      expect(runOrder([
        line(indent + deeper, 700, ['A quoted line.', 12, 0, 200]),
        line(72, first - 12, ['O', size, 0, size * 0.6]),
        line(indent, first, ['nce the bell rang,', 12, 0, 200]), line(indent, first - 12, ['we left.', 12, 0, 200]),
        line(72, first - 24, ['Back at the margin.', 12, 0, 200]),
      ])).toEqual(['A quoted line.', 'O', 'nce the bell rang,', 'we left.', 'Back at the margin.']);
    }
    // A larger letter starting a row, the row before having text only in later
    // columns, and one starting a paragraph's second line after an indented
    // first line, read after that row or line: its text is level with the
    // letter but not over it.
    expect(readAtRenderScale([
      line(233.7, 700, ['Baseline reading', 12, 0, 90]), line(353.7, 700, ['12.5', 12, 0, 24]),
      line(72, 688, ['A', 21, 0, 14.7]), line(233.7, 688, ['Second reading', 12, 0, 85]), line(353.7, 688, ['13.1', 12, 0, 24]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Baseline reading', '12.5', 'A', 'Second reading', '13.1']);
    expect(runOrder([
      line(84, 700, ['First line of the paragraph,', 12, 0, 260]),
      line(72, 688, ['A', 21, 0, 14.7], [' second line goes on.', 12, 0, 200]),
    ])).toEqual(['First line of the paragraph,', 'A', ' second line goes on.']);
    // A quotation at the paragraph's indent and pitch before a three-line drop
    // cap of usual size reads before it, though the cap's box rises into it.
    expect(runOrder([
      line(103.3, 700, ['"The rain never lets up."', 12, 0, 200]),
      line(72, 664, ['O', 46.3, 0, 27.8]),
      line(103.3, 688, ['nce the bell rang,', 12, 0, 200]), line(103.3, 676, ['we left the house', 12, 0, 200]),
      line(103.3, 664, ['and walked down', 12, 0, 200]), line(72, 652, ['to the river.', 12, 0, 200]),
    ])).toEqual(['"The rain never lets up."', 'O', 'nce the bell rang,', 'we left the house', 'and walked down', 'to the river.']);
    // A column of letters centered beside lines whose first their tops reach
    // still reads each before those lines, as the top order does.
    expect(runOrder([
      line(72, 588, ['A', 24, 0, 16]), line(150, 600, ['Meets every', 10, 0, 60]),
      line(150, 588, ['requirement of', 10, 0, 70]), line(150, 576, ['the standard.', 10, 0, 65]),
      line(72, 548, ['B', 24, 0, 16]), line(150, 560, ['Meets most', 10, 0, 55]),
      line(150, 548, ['requirements', 10, 0, 65]), line(150, 536, ['of the standard.', 10, 0, 75]),
    ])).toEqual(['A', 'Meets every', 'requirement of', 'the standard.', 'B', 'Meets most', 'requirements', 'of the standard.']);
    // A larger value at the start of a paragraph's second line reads on it.
    expect(runOrder([
      line(103, 700, ['The pressure rose above the recommended limit.', 12, 0, 250]),
      line(72, 686, ['40', 19, 0, 19]), line(94, 686, ['psi was the highest value.', 12, 0, 140]),
    ])).toEqual(['The pressure rose above the recommended limit.', '40', 'psi was the highest value.']);
    // A large number beginning a row reads after a header whose top is above
    // its own, and before the lines of a cell its top is level with.
    expect(readAtRenderScale([
      line(120, 616, ['Inspection result', 10, 0, 80]), line(72, 600, ['02', 24, 0, 26.7]),
      line(120, 600, ['Approved for operation', 10, 0, 105]),
    ], 'table')[0]!.items.map((item) => item.text)).toEqual(['Inspection result', '02', 'Approved for operation']);
    // A larger number centered beside a two-line cell, under a header row.
    for (const label of ['text', 'table'] as const) {
      expect(readAtRenderScale([
        line(72, 624, ['Step', 10, 0, 22]), line(120, 624, ['Description', 10, 0, 50]), line(72, 587, ['1', 30, 0, 16.5]),
        line(120, 600, ['Wraps onto more', 10, 0, 70]), line(120, 588, ['than one line in', 10, 0, 70]),
        line(72, 566, ['2', 10, 0, 6]), line(120, 566, ['Next row.', 10, 0, 40]),
      ], label)[0]!.items.map((item) => item.text))
        .toEqual(['Step', 'Description', '1', 'Wraps onto more', 'than one line in', '2', 'Next row.']);
      expect(readAtRenderScale([
        line(72, 587.33, ['1', 24, 0, 13.2]), line(110, 600, ['Unpack the box and', 10, 0, 90]),
        line(110, 588, ['check every part', 10, 0, 80]), line(110, 576, ['against the list.', 10, 0, 80]),
      ], label)[0]!.items.map((item) => item.text)).toEqual(['1', 'Unpack the box and', 'check every part', 'against the list.']);
    }
    // A large lead-in drawn as two words reads as one run, also when its second word is
    // the widest on its line.
    expect(runOrder([
      line(240.93, 512.25, ['That', 10.27, 0, 21.06]),
      line(72, 500, ['Late', 30.31, 0, 22.86]), line(102.36, 500, ['December', 30.31, 0, 108.67]),
      line(242.76, 499.92, ['the', 10.9, 0, 21.03]), line(282.46, 500.29, ['lake froze.', 10.9, 0, 50.09]),
      line(72, 480.88, ['It thawed in May.', 10.9, 0, 54.5]),
    ])).toEqual(['Late', 'December', 'That', 'the', 'lake froze.', 'It thawed in May.']);
    expect(runOrder([
      line(168.47, 511.44, ['In', 9.42, 0, 10.21]),
      line(72, 500, ['Late', 23.06, 0, 21.83]), line(102.55, 500, ['December', 23.06, 0, 48.08]),
      line(181.31, 499.81, ['the lake froze.', 9.52, 0, 45.18]),
    ])).toEqual(['Late', 'December', 'In', 'the lake froze.']);
  });

  test('keeps runs drawn at the same x in their order', () => {
    // A letter and a combining accent drawn as separate runs at the same origin.
    expect(runOrder([[...line(72, 600, ['Caf', 12]), ...line(90, 600, ['E', 12, 0, 7.2]), ...line(90, 600, ['́', 12, 0, 3.6])]]))
      .toEqual(['Caf', 'E', '́']);
    // A run drawn first and 0.85 pt higher, as its own baseline, stays on the line.
    expect(runOrder([[
      ...line(72, 600, ['Caf', 12]), ...line(90, 600.85, ['/', 12, 0, 3.6]), ...line(90, 600, ['O', 12, 0, 7.2]),
      ...line(100, 600, ['was open.', 12]),
    ]])).toEqual(['Caf', '/', 'O', 'was open.']);
    // A zero-width accent a little higher than its letter is no piece of it.
    expect(runOrder([[...line(90, 600, ['E', 12, 0, 7.2]), ...line(90, 600.3, ['́', 12, 0, 0])]])).toEqual(['E', '́']);
  });

  test('reads a diacritic drawn as a glyph of its own with its letter, as Poppler does', () => {
    // An accent drawn first over its letter reads after it.
    expect(runOrder([[
      ...line(72, 600, ['Caf', 12]), ...line(90, 600.85, ['́', 12, 0, 3.6]), ...line(90, 600, ['E', 12, 0, 7.2]),
      ...line(100, 600, ['was open.', 12]),
    ]])).toEqual(['Caf', 'E', '́', 'was open.']);
    // So does one raised over a capital, as LaTeX sets one, of its size or
    // smaller, spacing or combining, when the letter touches the rest of its
    // word, under a line set close enough to overlap it, and when wider than
    // its letter.
    for (const [accent, size] of [['́', 12], ['́', 9], ['´', 12]] as const) {
      expect(runOrder([
        [...line(72, 600, ['E', 12, 0, 8]), ...line(74, 602.34, [accent, size, 0, 4]), ...line(80, 600, ['cole', 12, 0, 24])],
        line(72, 586, ['Next line.', 12]),
      ])).toEqual(['E', accent, 'cole', 'Next line.']);
    }
    // It is spaced as its letter, so the word reads whole.
    for (const accent of ['́', '´']) {
      expect(readAtRenderScale([[...line(72, 600, ['E', 12, 0, 8]), ...line(74, 602.34, [accent, 12, 0, 4]), ...line(80, 600, ['cole', 12, 0, 24])]])[0]!.text)
        .toBe(`E${accent}cole`);
    }
    expect(runOrder([
      line(60, 611.5, ['Line above it', 12, 0, 200]),
      [...line(72, 600, ['E', 12, 0, 8]), ...line(74, 602.6, ['́', 9, 0, 4]), ...line(80, 600, ['cole', 12, 0, 24])],
    ])).toEqual(['Line above it', 'E', '́', 'cole']);
    expect(runOrder([[...line(72, 600, ['N', 12, 0, 8.7]), ...line(80.2, 602.34, ['´', 12, 0, 4]), ...line(80.7, 600, ['I', 12, 0, 3.3], ['VEL', 12, 0, 24])]]))
      .toEqual(['N', 'I', '´', 'VEL']);
    // A raised accent that pdf.js reads with the text after it reads after its letter.
    expect(runOrder([[...line(72, 600, ['E', 12, 0, 8.004]), ...line(74, 602.34, ['´ cole was open.', 12, 0, 76])], line(72, 586, ['Next line.', 12])]))
      .toEqual(['E', '´ cole was open.', 'Next line.']);
    // A letter is taken with the combining marks after it, and marks alone hold
    // none, so one drawn next to marks only keeps its place.
    expect(readAtRenderScale([[...line(72, 600, ['Ê', 12, 0, 8]), ...line(74, 602.34, ['́', 12, 0, 4]), ...line(80, 600, ['cole', 12, 0, 24])]])[0]!.text)
      .toBe('Ếcole');
    expect(runOrder([[...line(72, 600, ['cafe', 12, 0, 24]), ...line(91, 602.34, ['́', 12, 0, 4]), ...line(91, 602.34, ['̂', 12, 0, 4])]]))
      .toEqual(['̂', 'cafe', '́']);
    // Spaces at a run's ends are no letters, as Poppler skips them: a mark over
    // the letter before or after one is written on that letter.
    expect(runOrder([[...line(72, 600, ['Cafe ', 12, 0, 30]), ...line(91, 602.34, ['́', 12, 0, 4]), ...line(102, 600, ['noir', 12, 0, 24])]]))
      .toEqual(['Cafe ', '́', 'noir']);
    expect(readAtRenderScale([[...line(72, 600, ['Cafe ', 12, 0, 30]), ...line(91, 602.34, ['́', 12, 0, 4]), ...line(102, 600, ['noir', 12, 0, 24])]])[0]!.text)
      .toBe('Café noir');
    expect(readAtRenderScale([[...line(72, 600, ['Les', 12, 0, 18]), ...line(97, 602.34, ['́', 12, 0, 4]), ...line(90, 600, [' Ecole', 12, 0, 36])]])[0]!.text)
      .toBe('Les École');
    // So are spacing accents, on the side they are read.
    expect(readAtRenderScale([[...line(72, 600, ['Cafe ', 12, 0, 30]), ...line(91, 602.34, ['´', 12, 0, 4]), ...line(102, 600, ['noir', 12, 0, 24])]])[0]!.text)
      .toBe('Cafe´ noir');
    expect(readAtRenderScale([[...line(72, 600, ['Les', 12, 0, 18]), ...line(97, 602.34, ['´', 12, 0, 4]), ...line(90, 600, [' Ecole', 12, 0, 36])]])[0]!.text)
      .toBe('Les ´Ecole');
    // So are the diacritics a run starts with, over the letter before it.
    expect(readAtRenderScale([[...line(72, 600, ['Cafe ', 12, 0, 30]), ...line(90, 600, ['́noir', 12, 0, 30])]])[0]!.text)
      .toBe('Café noir');
    expect(readAtRenderScale([[...line(72, 600, ['Cafe ', 12, 0, 30]), ...line(90, 600, ['´noir', 12, 0, 30])]])[0]!.text)
      .toBe('Cafe´ noir');
    expect(readAtRenderScale([[...line(73, 602.34, ['´¨', 12, 0, 4]), ...line(72, 600, ['Etude', 12, 0, 30])]])[0]!.text)
      .toBe('´¨Etude');
    // Of a longer run, only the first, with the combining marks after it, lies
    // over the letter for certain; the next keeps its place, as it may be a quote.
    expect(readAtRenderScale([[...line(72, 600, ['Cafe ', 12, 0, 30]), ...line(90, 600, ['´¨ noir', 12, 0, 42])]])[0]!.text)
      .toBe('Cafe´ ¨ noir');
    expect(readAtRenderScale([[...line(72, 600, ['Cafe ', 12, 0, 30]), ...line(90, 600, ['´` noir', 12, 0, 42])]])[0]!.text)
      .toBe('Cafe´ ` noir');
    expect(readAtRenderScale([[...line(72, 600, ['Cafe ', 12, 0, 30]), ...line(90, 600, ['´`noir`', 12, 0, 42])]])[0]!.text)
      .toBe('Cafe´ `noir`');
    expect(readAtRenderScale([[...line(72, 600, ['Cafe ', 12, 0, 30]), ...line(90, 600, ['́̂noir', 12, 0, 36])]])[0]!.text)
      .toBe('Café̂ noir');
    expect(readAtRenderScale([[...line(73, 602.34, ['´', 12, 0, 4]), ...line(72, 600, ['Ecole ', 12, 0, 36]), ...line(109, 602.34, ['´', 12, 0, 4]), ...line(108, 600, ['Etude', 12, 0, 30]), ...line(109, 603, ['¨', 12, 0, 4])]])[0]!.text)
      .toBe('´Ecole ´¨Etude');
    // So does the next accent of a line of capitals, over that run's last letter.
    expect(runOrder([[
      ...line(72, 600, ['E', 12, 0, 8]), ...line(74, 602.34, ['´ COLE SUPE', 12, 0, 88]), ...line(156, 602.34, ['´ RIEURE', 12, 0, 64]),
    ], line(72, 586, ['Next line.', 12])])).toEqual(['E', '´ COLE SUPE', '´ RIEURE', 'Next line.']);
    // Such a run, holding more than diacritics, is spaced as itself.
    expect(readAtRenderScale([[
      ...line(72, 600, ['E', 12, 0, 8]), ...line(74, 602.34, ['´ COLE SUPE', 12, 0, 88]), ...line(156, 602.34, ['´ RIEURE', 12, 0, 64]),
      ...line(220, 600, [', Paris', 12, 0, 36]),
    ]])[0]!.text).toBe('E´ COLE SUPE´ RIEURE, Paris');
    // Two over one letter, drawn before and after it, read after it in the order drawn.
    expect(runOrder([[...line(72, 600, ['Vi', 12, 0, 8]), ...line(82, 602.34, ['̂', 12, 0, 4]), ...line(80, 600, ['e', 12, 0, 8]), ...line(82, 597.66, ['̣', 12, 0, 4]), ...line(88, 600, ['t', 12, 0, 4])]]))
      .toEqual(['Vi', 'e', '̂', '̣', 't']);
    expect(readAtRenderScale([[...line(72, 600, ['Vi', 12, 0, 8]), ...line(82, 602.34, ['̂', 12, 0, 4]), ...line(80, 600, ['e', 12, 0, 8]), ...line(82, 597.66, ['̣', 12, 0, 4]), ...line(88, 600, ['t', 12, 0, 4])]])[0]!.text)
      .toBe('Việt');
    // One over the first letter of a word reads before the word, in its line.
    expect(runOrder([[...line(72, 600, ['Les ', 12, 0, 24]), ...line(97, 602.34, ['´', 12, 0, 4]), ...line(96, 600, ['Ecole', 12, 0, 30])]]))
      .toEqual(['Les ', '´', 'Ecole']);
    // Combining marks there follow its first letter in the text, in the order
    // read; a spacing accent among them stays before the word.
    expect(readAtRenderScale([[...line(72, 600, ['Les ', 12, 0, 24]), ...line(97, 602.34, ['̂', 12, 0, 4]), ...line(96, 600, ['Ecole', 12, 0, 30]), ...line(97, 603, ['́', 12, 0, 4])]])[0]!.text)
      .toBe('Les Ếcole');
    for (const [first, second] of [['̂', '´'], ['´', '̂']]) {
      expect(readAtRenderScale([[...line(97, 602.34, [first, 12, 0, 4]), ...line(96, 600, ['Ecole', 12, 0, 30]), ...line(97, 603, [second, 12, 0, 4])]])[0]!.text)
        .toBe('´Êcole');
    }
    expect(readAtRenderScale([[...line(73, 602.34, ['́', 12, 0, 4]), ...line(72, 600, ['Ecole ', 12, 0, 36]), ...line(109, 602.34, ['́', 12, 0, 4]), ...line(108, 600, ['Etude', 12, 0, 30])]])[0]!.text)
      .toBe('École Étude');
    // So does one run of both over a letter: its combining marks follow the
    // letter, the word's first when read before it and its last when read after
    // it, also past a spacing accent read after it first.
    expect(readAtRenderScale([[...line(96, 602.34, ['´̂', 12, 0, 6]), ...line(96, 600, ['Ecole', 12, 0, 30])]])[0]!.text)
      .toBe('´Êcole');
    expect(readAtRenderScale([[...line(72, 600, ['cafe', 12, 0, 24]), ...line(90, 602.34, ['´̂', 12, 0, 6])]])[0]!.text)
      .toBe('cafê´');
    expect(readAtRenderScale([[...line(91, 602.34, ['´', 12, 0, 4]), ...line(72, 600, ['cafe', 12, 0, 24]), ...line(91, 602.34, ['̂', 12, 0, 4])]])[0]!.text)
      .toBe('cafê´');
    // It is spaced as that word, so it joins a piece before the word.
    expect(readAtRenderScale([[...line(72, 600, ['re', 12, 0, 10]), ...line(84, 602.34, ['´', 12, 0, 2]), ...line(82, 600, ['sume', 12, 0, 24])]])[0]!.text)
      .toBe('re´sume');
    // So is one opening a block, raised over its word in a taller font.
    expect(readAtRenderScale([[...inFont('tall', line(73, 604.5, ['´', 12, 0, 4])), ...inFont('low', line(72, 600, ['Ecole', 12, 0, 30]))]])[0]!.text)
      .toBe('´Ecole');
    // A diacritic marks no other, though Unicode counts `ˆ` and `ˇ` as letters,
    // so each is read; runs of almost no width at one place never mark each other.
    for (const accent of ['ˆ', 'ˇ']) {
      expect(runOrder([[...line(72, 600, ['Ech', 12, 0, 24]), ...line(73, 602.34, [accent, 12, 0, 6]), ...line(74, 604, ['´', 12, 0, 4])]]))
        .toEqual(['´', accent, 'Ech']);
    }
    expect(runOrder([[...line(72, 600, ['Next', 12, 0, 24]), ...line(100, 600, ['´a', 12, 0, 1e-20], ['´b', 12, 0, 1e-20]), ...line(110, 600, ['end', 12, 0, 18])]]))
      .toEqual(['Next', '´b', '´a', 'end']);
    // One over neither end of a letter keeps its place, as a hat set over a
    // math letter beside its subscript (arXiv 1810.04805), as Poppler reads it.
    const hat = [['s', 460.91, 364.36, 7.67, 16.36], ['ˆ', 467.87, 364.36, 8.18, 16.36], ['i,j', 468.58, 369.87, 12.99, 11.96], ['=', 487.78, 364.62, 9.23, 16.36]] as const;
    expect(mergeTextWithRegions([{ bbox: [0, 0, 918, 1188], label: 'text' }], hat.map(([text, x, y, width, height]) => (
      { text, x, y, width, height, baselineShare: 0.694 })))[0]!.items.map((item) => item.text)).toEqual(['s', 'ˆ', 'i,j', '=']);
    // So does one over a letter on another line or over punctuation.
    expect(runOrder([line(72, 600, ['x ', 12, 0, 12], ['ˆ', 12, 0, 6], [' y', 12, 0, 12]), line(60, 586, ['Below', 12, 0, 18.6])]))
      .toEqual(['x ', 'ˆ', ' y', 'Below']);
    expect(runOrder([[...line(72, 600, ['f(x)', 12, 0, 20]), ...line(87.5, 602.34, ['´', 12, 0, 4]), ...line(96, 600, ['= 1', 12, 0, 18])]]))
      .toEqual(['´', 'f(x)', '= 1']);
    // One marks a letter when its baseline is within 0.4 of the letter's height
    // and its middle within 0.3 of the letter's width of the letter's, as in Poppler.
    for (const [x, rise, order] of [[74, 4.5, ['E', '´', 'cole']], [74, 5, ['´', 'E', 'cole']], [76, 2.34, ['E', '´', 'cole']], [77, 2.34, ['´', 'E', 'cole']]] as const) {
      expect(runOrder([[...line(72, 600, ['E', 12, 0, 8]), ...line(x, 600 + rise, ['´', 12, 0, 4]), ...line(80, 600, ['cole', 12, 0, 24])]])).toEqual(order);
    }
    // A spacing accent drawn on its letter's baseline, its advance ending where
    // the next word starts, is no piece of that word.
    expect(runOrder([[...line(72, 600, ['Cafe', 12, 0, 24]), ...line(90, 600, ['´', 12, 0, 6]), ...line(96, 600, [' was open.', 12])]]))
      .toEqual(['Cafe', '´', ' was open.']);
    // Over runs drawn before and after it, as text drawn twice for bold, the
    // one drawn before marks it.
    expect(runOrder([[...line(72, 600, ['Cafe', 12, 0, 24]), ...line(91, 602.34, ['´', 12, 0, 4]), ...line(72.6, 600, ['Cafe', 12, 0, 24])]]))
      .toEqual(['Cafe', '´', 'Cafe']);
    // A run that only starts with a diacritic reads before no word.
    expect(runOrder([[...line(97, 600, ['´ x', 12, 0, 8]), ...line(96, 600, ['Ecole', 12, 0, 30])]])).toEqual(['Ecole', '´ x']);
    // A combining mark of no width drawn after its letter reads after it, at a
    // line end or where the next word starts.
    expect(runOrder([line(72, 600, ['caf', 12, 0, 18], ['e', 12, 0, 6], ['́', 12, 0, 0]), line(72, 586, ['Next line.', 12])]))
      .toEqual(['caf', 'e', '́', 'Next line.']);
    expect(runOrder([line(72, 600, ['caf', 12, 0, 18], ['e', 12, 0, 6], ['́', 12, 0, 0], [' was open.', 12, 0, 50])]))
      .toEqual(['caf', 'e', '́', ' was open.']);
  });

  test('keeps the top order for diacritics whose baseline is unknown', () => {
    // An accent drawn after its letter, taller and higher: it reads after the
    // letter only when both baselines are known.
    for (const [letterShare, accentShare, order] of [[0.694, 1, ['E', '́']], [undefined, 1, ['́', 'E']], [0.694, undefined, ['́', 'E']], [undefined, undefined, ['́', 'E']]] as const) {
      const items = [
        { text: 'E', x: 100, y: 100, width: 12, height: 30, baselineShare: letterShare },
        { text: '́', x: 104, y: 95, width: 4, height: 14, baselineShare: accentShare },
      ];
      expect(mergeTextWithRegions([{ bbox: [0, 0, 918, 1188], label: 'text' }], items)[0]!.items.map((item) => item.text)).toEqual(order);
    }
  });

  test('reads a run drawn in touching pieces as that run', () => {
    // A note number drawn in pieces at the end of a line, as a browser prints
    // "[15]": its closing bracket follows no word but reads with the rest.
    expect(runOrder([
      line(72, 700, ['as atmospheric CO2', 12, 0, 110]),
      [...line(72, 686, ['levels increase.', 12, 0, 88]), ...line(160, 690.75, ['[', 9.6, 0, 3.2], ['15', 9.6, 0, 9.6], [']', 9.6, 0, 3.2])],
      line(72, 672, ['The next line follows.', 12]),
    ])).toEqual(['as atmospheric CO2', 'levels increase.', '[', '15', ']', 'The next line follows.']);
    // A run with no baseline starting there on another line leaves the pieces whole.
    expect(runOrder([
      line(72, 700, ['as atmospheric CO2', 12, 0, 110]),
      [...line(72, 686, ['levels increase.', 12, 0, 88]), ...line(160, 690.75, ['[', 9.6, 0, 3.2], ['15', 9.6, 0, 9.6], [']', 9.6, 0, 3.2])],
      line(72, 672, ['The next line follows.', 12]),
      [{ str: 'V', transform: [12, 0, 0, 12, 163.2, 300], width: 12, dir: 'ttb', fontName: 'f' } as unknown as TextItem],
    ])).toEqual(['as atmospheric CO2', 'levels increase.', '[', '15', ']', 'The next line follows.', 'V']);
    // A mark set over the join of two pieces reads between them.
    expect(runOrder([[...line(72, 600, ['Value', 12, 0, 30]), ...line(101.5, 605, ['2', 7, 0, 3.5]), ...line(102.4, 600, ['nd part', 12, 0, 40])]]))
      .toEqual(['Value', '2', 'nd part']);
    // A first line beside a drop cap, in touching pieces or in one run, reads the same.
    const beside = (first: TextItem[]) => runOrder([
      line(72, 465.5, ['O', 19, 0, 28.5]), first,
      line(100.5, 464, ['bell', 12], ['rang', 12]), line(72, 454, ['and ', 12], ['all.', 12]),
    ]);
    expect(beside(line(100.5, 474, ['nce ', 12], ['the.', 12]))).toEqual(['O', 'nce ', 'the.', 'bell', 'rang', 'and ', 'all.']);
    expect(beside(line(100.5, 474, ['nce the.', 12]))).toEqual(['O', 'nce the.', 'bell', 'rang', 'and ', 'all.']);
    // A run touching a word on a baseline over rounding off it is drawn apart, not a piece of the word.
    expect(runOrder([[
      ...line(136.22, 600, ['B', 5.46, 0, 29.32]), ...line(72, 600, ['A', 9.01, 0, 60.66]),
      ...line(150.11, 601.21, ['m', 6.71, 0, 8.38]), ...line(132.66, 601.2, ['.', 9.01, 0, 3.37]),
    ]])).toEqual(['A', '.', 'B', 'm']);
    // A run with no baseline, here in vertical writing, starting by the next piece keeps the pieces apart.
    const vertical = { str: 'V', transform: [12, 0, 0, 12, 101.97, 500], width: 0.25, dir: 'ttb', fontName: 'f' } as unknown as TextItem;
    expect(runOrder([[...line(72, 500, ['Pieceo', 12, 0, 30]), ...line(102.6, 500, ['ne', 12, 0, 12]), vertical]])).toEqual(['Pieceo', 'V', 'ne']);
    const inside = { str: 'V', transform: [12, 0, 0, 12, 90, 500], width: 1, dir: 'ttb', fontName: 'f' } as unknown as TextItem;
    expect(runOrder([[...line(72, 500, ['Pieceo', 12, 0, 30]), ...line(102.4, 500, ['ne', 12, 0, 12]), inside]])).toEqual(['Pieceo', 'V', 'ne']);
    // Lines clipped by the top page edge have distinct true baselines, so are not pieces of one run.
    expect(runOrder([[...line(72, 791, ['Header', 12, 0, 36]), ...line(108, 784, ['Footer was read.', 12, 0, 96]), ...line(204, 791, ['.', 12, 0, 3])]]))
      .toEqual(['Header', '.', 'Footer was read.']);
    // A run level with the clipped line's word beside it reads as its next word, as on the rest of the page.
    expect(runOrder([[...line(72, 791, ['Header', 12, 0, 36]), ...line(108, 786.55, ['Footer was read.', 12, 0, 96]), ...line(204, 791, ['.', 12, 0, 3])]]))
      .toEqual(['Header', 'Footer was read.', '.']);
    expect(runOrder([[...line(72, 791, ['Header', 12, 0, 36]), ...line(110.4, 786.55, ['Detail', 12, 0, 33]), ...line(200, 791, ['page 1', 12, 0, 33])]]))
      .toEqual(['Header', 'Detail', 'page 1']);
    // Pieces of a huge size, as a malformed PDF may set, are checked against the baselines there are, not every one they span.
    const huge = [{ text: 'ab', x: 100 }, { text: 'cd', x: 120 }].map((run) => ({ ...run, y: 0, width: 20, height: 1e5, baselineShare: 0.8 }));
    const lookups = vi.spyOn(Map.prototype, 'get');
    try {
      expect(mergeTextWithRegions([{ bbox: [0, 0, 918, 2e5], label: 'text' }], huge)[0]!.items.map((item) => item.text)).toEqual(['ab', 'cd']);
      expect(lookups.mock.calls.length).toBeLessThan(1000);
    } finally {
      lookups.mockRestore();
    }
    // So are pieces drawn far above the page, their true baselines too far off to count one by one.
    expect(runOrder([line(72, 1e17, ['ab', 1, 0, 2], ['cd', 1, 0, 2]), ...['One', 'Two', 'Three', 'Four'].map((text, index) => line(72, 700 - index * 20, [text, 12]))]))
      .toEqual(['ab', 'cd', 'One', 'Two', 'Three', 'Four']);
    // And pieces on rows past the safe integers, in a region that reaches them.
    const far = 2 ** 56;
    const run = (text: string, x: number, y: number, height: number) => ({ text, x, y, width: height * 2, height, baselineShare: 0.5 });
    const farRegion: LayoutRegion = { bbox: [0, 0, 1000, far * 2], label: 'text' };
    const farOrder = mergeTextWithRegions([farRegion], [
      ...['One', 'Two', 'Three', 'Four', 'Five'].map((text, index) => run(text, 72, 100 + index * 20, 12)),
      run('ab', 72, far, 1), run('cd', 74, far, 1),
    ])[0]!.items.map((item) => item.text);
    expect(farOrder).toEqual(['One', 'Two', 'Three', 'Four', 'Five', 'ab', 'cd']);
  });

  test('uses baselines only on upright pages and for horizontal runs', () => {
    const styles = { f: { ascent: 0.905, descent: -0.212 } };
    const rotatedPage = normalizeTextItemsForLayout(line(72, 600, ['Upright text', 12]), { height: 612, transform: [0, 1, 1, 0, 0, 0] }, styles);
    expect(rotatedPage.map((item) => item.baselineShare)).toEqual([undefined]);
    // A viewport missing numbers takes the projection's defaults, which do not flip y.
    const partial = normalizeTextItemsForLayout(line(72, 600, ['Upright text', 12]), { height: 792, transform: [1, 0, 0] }, styles);
    expect(partial.map((item) => item.baselineShare)).toEqual([undefined]);
    const tilted = { str: 'Tilted', transform: [11.9, 0.4, 0, 12, 72, 600], width: 36, fontName: 'f' } as unknown as TextItem;
    const vertical = { str: 'Vertical', transform: [12, 0, 0, 12, 300, 600], width: 12, dir: 'ttb', fontName: 'f' } as unknown as TextItem;
    const upright = normalizeTextItemsForLayout([tilted, vertical, ...line(150, 600, ['Upright', 12])], { height: 792, transform: [1, 0, 0, -1, 0, 792] }, styles);
    expect(upright.map((item) => item.baselineShare?.toFixed(3))).toEqual([undefined, undefined, '0.905']);
  });

  test('reads text clipped by the top page edge by its true box', () => {
    // Only the largest run's top is clamped to the page edge.
    expect(runOrder([line(72, 781, ['Chapter ', 10], ['3 ', 11], ['Results', 13])])).toEqual(['Chapter ', '3 ', 'Results']);
    // A smaller citation in place on a clipped line.
    expect(runOrder([
      line(72, 785, ['Results show ', 12], ['(Lee 2021)', 6], [' a rise.', 12]),
      line(72, 771, ['The next line.', 12]),
    ])).toEqual(['Results show ', '(Lee 2021)', ' a rise.', 'The next line.']);
    // The clamped box would put this smaller line level with the clipped one.
    expect(runOrder([
      line(100, 791, ['Clipped header', 12]),
      line(72, 781.14, ['Small line below.', 8]),
    ])).toEqual(['Clipped header', 'Small line below.']);
    const clipped = normalizeTextItemsForLayout(line(72, 785, ['Clipped', 12]), { height: 792, transform: [1, 0, 0, -1, 0, 792] }, { f: { ascent: 0.905 } });
    expect(clipped.map(({ y, baselineShare, clippedShare }) => [y, baselineShare?.toFixed(3), clippedShare?.toFixed(3)])).toEqual([[0, '0.905', '0.322']]);
    // A font ascent too large to place leaves its run's baseline unknown,
    // whether it overflows on the page or at the render scale.
    for (const font of ['huge', 'vast']) {
      expect(runOrder([
        inFont(font, line(300, 700, ['Huge', 12])),
        ...['One', 'Two', 'Three'].map((text, index) => line(200 - index * 60, 680 - index * 20, [text, 12])),
      ])).toEqual(['Huge', 'One', 'Two', 'Three']);
    }
    // A smaller accent raised over a clipped capital reads after it by their
    // true baselines.
    expect(runOrder([[...line(72, 774, ['E', 36, 0, 25.2]), ...line(82.6, 777, ['´', 12, 0, 4]), ...line(97.2, 774, ['cole', 36, 0, 72])]]))
      .toEqual(['E', '´', 'cole']);
    // Such a run keeps its clamped box, under a clipped line above it.
    expect(runOrder([line(100, 791, ['Header', 12]), inFont('vast', line(72, 780, ['Vast', 12]))])).toEqual(['Header', 'Vast']);
    // So do runs drawn so far above the page that their true boxes overflow there.
    expect(runOrder([line(300, 1.5e308, ['Far', 12]), line(100, 1.6e308, ['Farther', 12]), line(72, 700, ['Body', 12])])).toEqual(['Farther', 'Far', 'Body']);
    const huge = normalizeTextItemsForLayout(inFont('huge', line(300, 700, ['Huge', 12])), { height: 792, transform: [1, 0, 0, -1, 0, 792] }, { huge: { ascent: 1e308 } });
    expect(huge.map(({ y, baselineShare, clippedShare }) => [y, baselineShare, clippedShare])).toEqual([[0, undefined, undefined]]);
  });

  test('keeps a run with no baseline after the run before it from the top', () => {
    const tilted = { str: 'Tilted', transform: [11.9, 0.4, 0, 12, 72, 588], width: 36, fontName: 'f' } as unknown as TextItem;
    expect(runOrder([line(72, 600, ['Above.', 12]), [tilted], line(72, 576, ['Below.', 12])])).toEqual(['Above.', 'Tilted', 'Below.']);
  });

  test('reads the smallest layouts that each rule decides', () => {
    // Render-scale runs in pdf.js order, named in true reading order. Each is
    // the smallest generated layout that reads wrongly without its rule.
    type Run = [text: string, x: number, y: number, width: number, height: number, baselineShare: number];
    const cases: Array<[LayoutRegion['label'], Run[]]> = [
      // An anchor overlaps its mark vertically.
      ['table', [['a', 200.62, 318.52, 164.17, 18.85, 1], ['b', 108, 386.86, 85.38, 17.7, 0.905]]],
      // A mark is never another mark's anchor.
      ['table', [['c', 108, 257.13, 85.79, 34.12, 1], ['d', 194.21, 254.36, 31.77, 26.48, 1], ['a', 108, 239.58, 65.46, 21.35, 1], ['b', 438.82, 236.27, 115.76, 24.66, 1]]],
      // A run is no drop cap of a line whose text is taller than it, though a mark there is smaller.
      ['table', [['b', 219.39, 271.13, 4.75, 7.92, 1], ['c', 227.24, 279.83, 50.24, 7.01, 1], ['e', 390.94, 271.05, 4.64, 7.74, 1], ['a', 108, 273.63, 111.24, 13.22, 1], ['d', 321.99, 273.63, 69.02, 13.22, 1]]],
      // A drop cap is never an anchor.
      ['text', [['a', 108, 317.57, 21.41, 37.17, 0.7], ['b', 131.8, 316.28, 134.5, 14.34, 0.7], ['c', 129.71, 330.27, 12.27, 10.22, 0.7], ['d', 143.44, 333.55, 83.94, 14.34, 0.7]]],
      // Marks on a run's baseline are not its line text.
      ['table', [['a', 197.29, 87.34, 112.35, 18.1, 0.7], ['b', 310.59, 84.66, 14.16, 11.8, 0.7], ['c', 328.07, 84.24, 13.7, 11.42, 0.7], ['d', 353.98, 87.34, 69.74, 18.1, 0.7]]],
      // A mark at its word's edge has no own text within reach.
      ['text', [['b', 814.65, 226.68, 18.73, 8.38, 0.905], ['a', 726.48, 223.49, 86.28, 11.9, 0.905], ['c', 726.48, 233.68, 89.13, 14.81, 1]]],
      // A mark sharing a baseline is smaller than the anchor's line.
      ['text', [['a', 156.82, 176.91, 73.7, 29.83, 1], ['b', 294.34, 186.85, 152.16, 19.88, 1], ['c', 248.33, 200.53, 104.03, 31.95, 1], ['d', 370.77, 212.6, 81.53, 19.88, 1]]],
      // A level anchor comes before a nearer one.
      ['text', [['a', 108, 114.76, 44.4, 19.81, 0.7], ['b', 108, 131.85, 44.87, 20.41, 0.7], ['c', 153.85, 133.65, 10.88, 9.07, 0.7], ['d', 177.47, 136.89, 32.66, 13.21, 0.7]]],
      // A mark not level with its anchor does not overlap it.
      ['table', [['a', 225.29, 236.04, 12.2, 10.17, 0.905], ['b', 147.02, 243.83, 82, 16.35, 0.905]]],
      // A run is beside a taller one only within that run's height.
      ['text', [['a', 178.09, 337.62, 35.66, 21.34, 0.7], ['b', 349.34, 340.14, 43.41, 36, 0.7], ['c', 255.52, 351.02, 29.06, 28.09, 0.7]]],
      // A mark touching its anchor within rounding is beside it.
      ['table', [['b', 248.59, 103.78, 11.43, 9.52, 0.7], ['a', 108, 110.25, 140.65, 17.59, 0.7]]],
      // A drop cap begins its own line.
      ['text', [['a', 627.47, 331.73, 10.31, 8.59, 1], ['b', 243.15, 346.22, 10.57, 8.81, 1], ['c', 505.26, 342.78, 103.54, 15.43, 1], ['d', 610.16, 340.06, 11.83, 9.86, 1]]],
      // A drop cap begins its own line, on another layout.
      ['text', [['a', 222.27, 235.47, 11.94, 12.5, 1], ['b', 164.52, 239.27, 38.78, 22.7, 1], ['c', 117.67, 255.43, 14.54, 14.63, 1]]],
      // Nothing level with a drop cap lies to its left.
      ['text', [['a', 191.66, 212.49, 39.95, 19.75, 0.7], ['b', 231.39, 210.94, 8.29, 13.82, 0.7], ['c', 245.67, 209.17, 7.68, 12.79, 0.7], ['d', 399.38, 212.94, 7.59, 12.65, 0.7], ['e', 413.53, 212.49, 160.74, 19.75, 0.7]]],
      // A drop cap opens only a line of shorter text.
      ['text', [['a', 229.43, 458.66, 4.73, 7.88, 0.7], ['b', 237.56, 455.9, 9.54, 7.95, 0.7], ['c', 255.3, 456.8, 151.65, 15.22, 0.7], ['d', 406.39, 458.51, 4.63, 7.72, 0.7]]],
      // A drop cap is taller than its line text.
      ['text', [['a', 108, 240.77, 89.78, 20.17, 0.905], ['b', 199.23, 255.45, 6.31, 10.51, 0.905], ['c', 211.45, 239.69, 16.36, 13.64, 0.905], ['d', 243.36, 240.77, 89.19, 20.17, 0.905]]],
      // Text left of a drop cap above its baseline means it is not one.
      ['text', [['a', 108, 126.18, 118.29, 15.29, 0.7], ['b', 378.83, 129.92, 37.84, 7.81, 0.7], ['c', 108, 134.33, 70.59, 22.23, 0.905], ['d', 178.61, 131.55, 10.19, 16.98, 0.7], ['e', 378.83, 145.59, 93.09, 12.66, 0.7]]],
      // Only lines that start beside a drop cap count.
      ['text', [['c', 184.08, 143.12, 40.24, 22.7, 0.7], ['a', 481.14, 131.1, 7.81, 13.01, 0.7], ['b', 108, 139.06, 75.73, 28.49, 0.7]]],
      // A drop cap whose line's baseline lies within its box, off its own.
      ['text', [['a', 108, 101.22, 38.97, 38.53, 1], ['b', 148.42, 99.86, 129.47, 17.56, 1], ['c', 148.21, 122.81, 140.9, 17.56, 1]]],
      // Text left of a drop cap above its baseline means it is not one, on another layout.
      ['text', [['a', 108, 211.1, 57.96, 14.8, 0.905], ['b', 168.25, 212.4, 25.05, 12.09, 1], ['c', 108, 221.07, 66.28, 24.68, 1], ['d', 174.75, 219.37, 11.39, 18.98, 1], ['e', 503.74, 240.41, 10.89, 9.07, 1]]],
      // A drop cap opens only a line of shorter text, on another layout.
      ['text', [['a', 257.24, 109.39, 15.38, 12.82, 0.7], ['b', 247.77, 114.73, 7.11, 11.85, 0.7], ['c', 254.68, 120.39, 10.74, 19.56, 0.7], ['e', 400.4, 123.55, 40.94, 15.05, 0.7], ['d', 389.64, 118.18, 6.08, 10.14, 0.7]]],
      // A drop cap's line and the line it opens are a line apart: labels side by side read top to bottom.
      ['text', [['a', 731.48, 386.38, 7.47, 9.3, 1], ['b', 760.58, 388.35, 21.53, 11.23, 1], ['c', 701.11, 391.39, 17.64, 15.77, 1]]],
      // A mark takes a word with free space beside it over one it touches within rounding.
      ['table', [['a', 140.67, 420.81, 91, 19.39, 1], ['d', 239.5, 445.28, 46, 19.39, 1], ['c', 141.07, 434.05, 93.95, 30.62, 1], ['b', 232.76, 433.14, 7.27, 12.12, 1]]],
      // A mark that follows a run is set against it or a smaller run after its start, not any run.
      ['table', [['b', 256.55, 243.79, 12.56, 10.46, 0.905], ['c', 157.62, 247.53, 84.23, 18.42, 0.905], ['a', 216.18, 230.38, 40.53, 18.42, 0.905]]],
      // A mark set off no word joins the line it is level with and beside.
      ['text', [['a', 108, 380.95, 37.58, 47.08, 0.7], ['d', 223.04, 380.5, 61.93, 16.36, 0.7], ['b', 148.14, 374.11, 53.02, 25.49, 0.7], ['c', 201.83, 379.16, 5.96, 9.93, 0.7], ['e', 148.4, 402.03, 128.38, 16.36, 0.7]]],
      // A centered cell lies within its row's extent, not only its widest run's box.
      ['table', [['a', 108, 161.94, 40.38, 19.89, 1], ['b', 148.55, 166.94, 40.48, 16.45, 0.905], ['c', 397.54, 164.89, 55.66, 13.99, 0.905]]],
      // A centered line is level with a run of the other line.
      ['table', [['a', 248.26, 299.05, 98.33, 18.31, 0.905], ['b', 153.71, 323.38, 90.92, 18.31, 0.905], ['c', 783.05, 298.22, 53.13, 46.11, 0.905]]],
      // That run may be any of the other line's, not only its widest.
      ['text', [['b', 404.53, 144.04, 73.5, 25.79, 1], ['a', 108, 157.25, 57.29, 12.58, 1], ['c', 727.89, 159.44, 29.41, 8.21, 1]]],
      // A centered line lies within the other by its text, not its whole extent.
      ['table', [['b', 234.62, 434.9, 38.9, 16.54, 0.7], ['a', 108, 426.95, 125.43, 19.53, 1], ['c', 416.94, 423.09, 142.35, 27.26, 0.7]]],
      // Centered lines sit side by side, not one over the other.
      ['table', [['a', 197.74, 224.09, 109.94, 13.93, 1], ['b', 108, 236.72, 145.2, 13.93, 1], ['c', 692.53, 222.98, 16.73, 27.67, 1]]],
      // Only lines with runs of their own join as centered cells.
      ['table', [['d', 108, 225.34, 45.56, 23.06, 1], ['a', 163.03, 216.35, 6.53, 10.89, 1], ['e', 340.13, 230.58, 141.14, 17.82, 1], ['b', 169.88, 207.05, 39.08, 17.82, 1], ['c', 212.9, 216.83, 30.68, 11.49, 0.7]]],
      // Only lines with runs of their own join as centered cells, on another layout.
      ['text', [['b', 203.47, 469.62, 96.57, 19.35, 0.7], ['a', 108, 464.66, 94.92, 26.43, 0.7], ['d', 170.29, 477, 8.56, 14.27, 0.7], ['e', 179.43, 486.49, 145.51, 19.35, 0.7], ['c', 108, 483.82, 61.31, 23.16, 0.7]]],
      // Level baselines read as one line.
      ['table', [['a', 108, 0.23, 104.44, 24.37, 1], ['b', 452.61, 5.36, 45.19, 14.11, 0.905]]],
      // A drop cap is taller than its line text, on another layout.
      ['text', [['a', 214.24, 441.6, 12.48, 13.99, 0.905], ['b', 171.86, 448.4, 26.7, 20.23, 0.905], ['c', 286.55, 451.53, 27.44, 24.57, 0.905]]],
      // A drop cap's line and the line it opens are a line apart either way.
      ['text', [['a', 604.45, 154.77, 22.83, 19.58, 0.905], ['b', 661.75, 167.55, 13.98, 11.57, 0.905], ['c', 526.91, 170.4, 52.66, 27.3, 0.905]]],
      // A level anchor comes before a nearer one, on another layout.
      ['text', [['a', 154.75, 411.13, 55.74, 17.43, 0.905], ['b', 211.6, 422.92, 5.55, 9.25, 0.905], ['c', 207.48, 429.79, 6.07, 10.11, 0.905], ['d', 217.53, 431.63, 84.12, 17.43, 0.905]]],
      // A mark set off no word joins the line it is level with and beside, on another layout.
      ['text', [['a', 108, 281.54, 29.66, 28.6, 0.905], ['b', 138.11, 282.32, 49.81, 14.88, 0.905], ['c', 140.4, 294.74, 37.81, 14.88, 0.905], ['d', 744.76, 281.3, 40.29, 29.73, 0.905]]],
      // A mark raised to within the line tolerance of the row above lies over one of its runs, so is not on it.
      ['text', [['a', 108, 98.44, 66, 13, 0.7], ['b', 427.24, 98.47, 4.58, 7.63, 0.7], ['c', 442.16, 98.44, 77.37, 13, 0.7], ['d', 108, 102.11, 6.18, 10.3, 0.7], ['e', 118.31, 108.35, 115.95, 19.02, 0.7], ['f', 427.24, 112.56, 82.78, 13, 0.7]]],
      // A mark's text is on its baseline within rounding, not set slightly off it.
      ['table', [['a', 108, 11.04, 50.91, 19.77, 0.905], ['b', 108, 27.25, 66.65, 24.74, 0.905], ['c', 174.19, 30.01, 27.45, 19.21, 0.905], ['d', 384.15, 31.59, 74.13, 16.05, 0.905]]],
      // A drop cap is taller than its line text, in a table row.
      ['table', [['a', 471.6, 566.87, 6.59, 4.67, 1], ['b', 699.19, 560.48, 83.48, 11.05, 1], ['c', 108, 568.33, 82.68, 16.88, 1], ['d', 699.19, 567.11, 56.93, 18.1, 1]]],
      // A line starting at or before a drop cap that its top reaches means it is not one.
      ['table', [['a', 108, 515.82, 45.82, 8.77, 0.7], ['b', 154.14, 516.94, 9.93, 7.17, 0.7], ['c', 108, 518, 90.66, 17.55, 1], ['d', 199.44, 533.69, 5.8, 9.67, 0.7], ['e', 419.95, 525.31, 7.12, 5.93, 0.7]]],
      // So does one starting at or before it below the line it opens.
      ['table', [['a', 108, 310.17, 40.21, 13.32, 1], ['b', 452.56, 314.15, 8.17, 5.36, 1], ['c', 108, 316.04, 120.3, 24.37, 1], ['d', 400.75, 327.09, 28.6, 13.32, 1]]],
      // So does one starting at or before it whose baseline reaches into the line it opens.
      ['text', [['c', 556.71, 298.85, 8.1, 6.75, 1], ['e', 814.56, 304.62, 78.04, 10.6, 1], ['d', 108, 299.8, 104.76, 15.42, 1], ['a', 108, 295.12, 21.27, 6.66, 1], ['b', 467.24, 294.36, 89.21, 10.6, 0.7]]],
      // A mark may take a drop cap that opens the mark's own line.
      ['table', [['a', 108, 323.01, 74.67, 15.2, 0.905], ['b', 108, 337.3, 82.37, 22.5, 0.905], ['c', 190.81, 337.41, 13.79, 11.49, 0.905], ['d', 476, 351.45, 10.4, 8.66, 0.905]]],
      // A run is set against a word through a smaller run only on another baseline.
      ['text', [['e1', 454.98, 663.13, 6.89, 11.49, 1], ['c1', 440.88, 662.71, 14.29, 11.91, 1], ['a1', 337.65, 654.15, 52.04, 18.06, 1], ['b1', 393.62, 654.15, 46.16, 18.06, 1], ['d1', 443.71, 670.59, 5.42, 18.06, 1]]],
      // A run that may be a drop cap reaches only a line of shorter text, so opens no row of taller cells.
      ['table', [['a1', 108, 69.7, 60.96, 11.15, 0.91], ['d1', 849.87, 64.5, 37.07, 17.25, 0.7], ['c1', 416.49, 69.29, 34.25, 11.98, 0.7], ['b1', 169.23, 77.4, 4.4, 7.33, 0.7]]],
      // Only lines with runs of their own join as centered cells, on a third layout.
      ['table', [['a1', 108, 514.56, 88.9, 19.38, 0.91], ['b1', 197.09, 517.83, 6.61, 11.02, 0.91], ['c1', 108, 531.2, 86.86, 19.38, 0.91], ['d1', 195.89, 524.66, 7.35, 12.24, 0.91], ['e1', 244.72, 519.41, 104.04, 32.41, 0.91]]],
      // A first word whose box holds only marks' baseline is no drop cap, so may take its mark.
      ['table', [['a1', 108, 284.26, 60.56, 17.33, 1], ['b1', 173.21, 284.26, 58.63, 17.33, 1], ['c1', 232.15, 292.29, 7.79, 12.98, 1], ['d1', 108, 300.63, 44.96, 17.33, 1], ['e1', 153.82, 292.84, 14.91, 12.43, 1]]],
      // A mark is kept from a run that may be a cap only when set against a word on its baseline, not far from one.
      ['table', [['a', 108, 99.36, 63.21, 20.91, 0.905], ['d', 385.62, 109.19, 18.27, 15.23, 0.905], ['c', 269.47, 104.24, 57.68, 15.52, 0.905], ['b', 172.2, 111.57, 15.78, 13.15, 0.905]]],
      // A drop cap begins its own line, on a third layout.
      ['table', [['a1', 108, 376.33, 11.01, 9.18, 0.91], ['b1', 132.4, 380.99, 61.2, 13.97, 0.91], ['c1', 194.9, 375.86, 5.85, 9.76, 0.9]]],
      // A line level with a run that may be a drop cap does not join its line.
      ['text', [['a', 108, 280.67, 26.22, 7.37, 0.7], ['b', 457.11, 278.64, 62.77, 11.44, 0.7], ['c', 108, 277.97, 86.2, 22.34, 1], ['d', 457.11, 286.29, 70.44, 20.01, 0.7], ['e', 529.73, 289.01, 46.73, 16.13, 0.7]]],
      // Runs at one x on a baseline keep the top order.
      ['text', [['a', 108, 240.46, 81.21, 12.86, 0.7], ['b', 108, 240.73, 14.27, 11.89, 0.7]]],
      // Touching runs of one size in two fonts, as in a formula, are not one run.
      ['text', [['a', 555.93, 307.28, 10.04, 10.46, 0.694], ['b', 571.61, 308.75, 9.96, 14.94, 0.75], ['c', 733.28, 306.69, 9.34, 10.46, 0.75], ['d', 742.62, 307.28, 6.22, 10.46, 0.694]]],
      // A note number in pieces, the first narrower than rounding, is one run.
      ['text', [['a', 108, 374.23, 82.53, 14.8, 0.905], ['b', 194.54, 374.23, 145.62, 14.8, 0.905], ['c', 108, 383.23, 0.86, 9.87, 0.905], ['d', 108.75, 383.23, 2.14, 9.87, 0.905], ['e', 111.17, 383.23, 2.93, 9.87, 0.905], ['f', 126.07, 388.2, 69.42, 14.8, 0.905]]],
      // An accent in two pieces at its letter's origin reads after the letter, in its first piece's place.
      ['table', [['c', 306.81, 369.52, 2.33, 18.4, 1], ['a', 303.3, 369.52, 11.04, 18.4, 1], ['b', 303.3, 369.52, 3.19, 18.4, 1]]],
      // A run of the pieces' size at the next piece's origin, its baseline over the line tolerance off, leaves them whole.
      ['text', [['c', 220.31, 334.41, 5.7, 19, 1], ['b', 220.31, 336.59, 11.4, 19, 1], ['a', 108, 335.84, 112.31, 19, 1]]],
      // So does a larger run overlaid across the join on nearly their baseline, and a smaller one at the first piece's origin.
      ['text', [['a', 190.53, 192.15, 2.9, 12.33, 0.905], ['b', 193.85, 192.15, 4.49, 12.33, 0.905], ['c', 192.63, 192.49, 7.47, 12.45, 0.905]]],
      ['table', [['a', 414.87, 209.4, 60.46, 10.4, 1], ['c', 450.22, 205.84, 76.96, 25.65, 1], ['b', 414.87, 205.84, 35.39, 25.65, 1]]],
      // A mark level with the next piece holds them apart though its baseline is further off than their height, as theirs lies below their box.
      ['text', [['a', 10, 100, 20, 40, 1.1], ['b', 29.5, 98.1, 1, 4, 0.7], ['c', 30, 100, 20, 40, 1.1]]],
      // Or when its own lies far below its box, as a font's ascent may set.
      ['text', [['a', 10, 0, 20, 24, 0.5], ['b', 29.8, 0, 1, 15, 10], ['c', 30, 0, 20, 24, 0.5]]],
      // Or when theirs lies above their middle and its own below.
      ['text', [['a', 10, 80, 20, 36, 0.06], ['b', 29.9, 110, 1, 8, 1.4], ['c', 30, 80, 20, 36, 0.06]]],
      // Runs of a line with runs of their size further along are a line of text, not a label, so its marks stay in place.
      ['text', [['a', 143.59, 440.98, 112.43, 12.84, 0.7], ['b', 259.26, 440.98, 64.26, 12.84, 0.7], ['c', 323.38, 438.19, 5.59, 9.32, 0.7], ['d', 333, 438.28, 11.06, 9.22, 0.7], ['e', 348.1, 440.98, 41.3, 12.84, 0.7], ['f', 397.29, 443.03, 70.67, 9.91, 0.7]]],
      // Runs of one size with a mark set between them are not one label, in text and in a formula.
      ['text', [['b', 162, 909.36, 154.18, 14.94, 0.678], ['c', 319.91, 906.98, 5.23, 10.46, 0.678], ['d', 325.89, 909.36, 329.68, 14.94, 0.678], ['a', 669.4, 906.35, 5.96, 10.46, 0.694], ['e', 661.09, 909.83, 9.82, 10.46, 0.75]]],
      ['text', [['f', 659.71, 709.04, 35.67, 15.84, 0.9053], ['a', 165.73, 707.33, 13, 18, 0.8911], ['b', 178.73, 716.49, 6.39, 12.78, 0.8911], ['c', 188.51, 707.33, 12.01, 18, 0.8911], ['d', 200.51, 707.33, 13, 18, 0.8911], ['e', 213.52, 716.49, 6.39, 12.78, 0.8911], ['g', 236.37, 718.58, 10.15, 18, 0.8911]]],
      // A mark read with a run on another line is no next word of its own line.
      ['text', [['a', 200, 89.14, 60, 12, 0.905], ['d', 60, 94.57, 3, 6, 0.905], ['b', 0, 97.47, 30, 6, 0.905], ['c', 48, 97.47, 9, 6, 0.905], ['e', 64, 95.71, 30, 18, 0.905]]],
      // One read with the joining run, or with a run on that line, is.
      ['text', [['a', 200.73, 196.17, 15.24, 12.7, 0.905], ['b', 219.29, 194.53, 68.99, 11.72, 0.7], ['c', 424.1, 187.41, 59.97, 16.93, 0.905]]],
      ['text', [['c', 777.61, 346.51, 122.1, 14.63, 1], ['b', 713.94, 356.04, 59.77, 8.92, 0.7], ['a', 704.96, 355.07, 5.63, 9.38, 1]]],
      // A mark read with a drop cap reads with the line the cap opens.
      ['text', [['a', 0, 6, 10, 30, 0.905], ['b', 7.8, 13.07, 2, 6, 0.905], ['c', 11, 10, 3, 6, 0.905], ['d', 15, 13, 3, 5.5, 1], ['e', 24, 6.57, 60, 12, 0.905], ['f', 24, 22.29, 60, 12, 0.905]]],
      ['table', [['a', 108, 304.68, 115.14, 19.09, 0.905], ['b', 227.56, 314.37, 36.7, 10.39, 0.905], ['c', 265.62, 310.12, 138.1, 19.09, 0.905], ['d', 425.3, 298.71, 62.06, 29.24, 0.905], ['e', 492.64, 306.96, 134.37, 19.09, 0.905], ['f', 632.74, 309.98, 84.77, 19.09, 0.905]]],
      // A label's words share its result only at its size and position, and the text beside it per line.
      ['text', [['a', 70, 49.71, 60, 18, 0.905], ['b', 40, 57.65, 30, 27.9, 0.905], ['c', 90, 56.48, 4, 28.2, 0.905], ['e', 100, 57.56, 30, 27, 0.905], ['f', 131.5, 71.64, 200, 12, 0.905], ['d', 120, 65.14, 6, 12, 0.905]]],
      ['text', [['b', 116, 52.3, 20, 27, 1.1], ['c', 142, 52.3, 30, 27, 1.1], ['d', 171.5, 52.3, 12, 27, 1.1], ['e', 261.5, 65.71, 40, 18, 0.905], ['a', 120, 59.14, 6, 12, 0.905]]],
    ];
    for (const [label, runs] of cases) {
      const items = runs.map(([text, x, y, width, height, baselineShare]) => ({ text, x, y, width, height, baselineShare }));
      expect(mergeTextWithRegions([{ bbox: [0, 0, 918, 1350], label }], items)[0]!.items.map((item) => item.text), JSON.stringify(runs))
        .toEqual(runs.map(([text]) => text).sort());
    }
  });
});
