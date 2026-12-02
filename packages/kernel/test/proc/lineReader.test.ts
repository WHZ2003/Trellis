import { describe, expect, test } from 'vitest';
import { createLineSplitter } from '../../src/proc/lineReader.js';

function split(chunks: string[]): string[] {
  const lines: string[] = [];
  const s = createLineSplitter((l) => lines.push(l));
  for (const c of chunks) s.write(Buffer.from(c));
  s.end();
  return lines;
}

describe('createLineSplitter', () => {
  test('strips exactly one trailing CR: a line ending \\r\\r\\n keeps one \\r', () => {
    expect(split(['a\r\r\n', 'b\r\n'])).toEqual(['a\r', 'b']);
  });

  test('handles lines split across chunks and a trailing partial line', () => {
    expect(split(['ab', 'c\r', '\nde'])).toEqual(['abc', 'de']);
  });
});
