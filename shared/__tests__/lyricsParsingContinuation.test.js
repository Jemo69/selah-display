import { describe, expect, it } from 'vitest';
import { processRawTextToLines, MAX_GROUP_LINES } from '../lyricsParsing.js';

const groups = (lines) => lines.filter((item) => item && typeof item === 'object' && item.type === 'normal-group');

describe('trailing + continuation marker', () => {
  it('joins three marked lines into one group of three', () => {
    const result = processRawTextToLines(
      'Amazing grace +\nhow sweet the sound +\nthat saved a wretch like me'
    );

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('normal-group');
    expect(result[0].lines).toEqual([
      'Amazing grace',
      'how sweet the sound',
      'that saved a wretch like me',
    ]);
    // Existing pair consumers still read line1/line2.
    expect(result[0].line1).toBe('Amazing grace');
    expect(result[0].line2).toBe('how sweet the sound');
  });

  it('never carries the marker into display or search text', () => {
    const result = processRawTextToLines('Amazing grace +\nhow sweet the sound\nthat saved a wretch');

    const text = result
      .map((item) => (typeof item === 'string' ? item : `${item.displayText} ${item.searchText}`))
      .join(' ');
    expect(text).not.toContain('+');
    expect(text).toContain('Amazing grace');
  });

  it('ends the run at a blank line even when the line before it is marked', () => {
    const result = processRawTextToLines('one +\ntwo +\nthree +\n\nfour');

    // A run that crossed the blank would be one group of four lines instead.
    expect(groups(result).map((group) => group.lines)).toEqual([['one', 'two', 'three']]);
    expect(result).toContain('four');
  });

  it('caps a continued run at four lines', () => {
    const result = processRawTextToLines('one +\ntwo +\nthree +\nfour +\nfive');

    const grouped = groups(result);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].lines).toEqual(['one', 'two', 'three', 'four']);
    expect(grouped[0].lines).toHaveLength(MAX_GROUP_LINES);
    expect(result).toContain('five');
  });

  it('leaves ChordPro chord lines alone', () => {
    const result = processRawTextToLines('[C]Amazing grace\n[G]how sweet the sound');

    expect(result).toHaveLength(1);
    expect(result[0].displayText).toBe('[C]Amazing grace\n[G]how sweet the sound');
  });

  it('does not read an augmented chord as a continuation marker', () => {
    const result = processRawTextToLines('[C+]\nhow sweet the sound');

    expect(result).toContain('[C+]');
    expect(groups(result)).toHaveLength(0);
  });
});
