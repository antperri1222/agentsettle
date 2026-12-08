// Exact, deterministic length statistics for a deliverable, so an agent checks
// "at most 300 words" by counting rather than estimating.

export interface TextStats {
  words: number;
  characters: number;
  characters_excluding_whitespace: number;
  lines: number;
  non_empty_lines: number;
  paragraphs: number;
  bytes_utf8: number;
  counting_rules: string;
}

export const COUNTING_RULES =
  'words = whitespace-separated tokens containing at least one letter or digit (so "#", "-", "—" alone are not words; "don\'t" and "e-mail" are one word each); ' +
  'characters = Unicode code points (an emoji is 1, CRLF is 2); lines = line breaks + 1 (a trailing newline does not add a line); ' +
  'paragraphs = blocks of non-empty lines separated by at least one blank line.';

const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;

export function textStats(text: string): TextStats {
  const codePoints = [...text];
  const tokens = text.split(/\s+/u).filter((t) => t.length > 0);
  const body = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const lines = body.length === 0 ? [] : body.split('\n');
  return {
    words: tokens.filter((t) => HAS_WORD_CHAR.test(t)).length,
    characters: codePoints.length,
    characters_excluding_whitespace: codePoints.filter((c) => !/\s/u.test(c)).length,
    lines: lines.length,
    non_empty_lines: lines.filter((l) => l.trim().length > 0).length,
    paragraphs: body.split(/\n[ \t]*\n/).filter((p) => p.trim().length > 0).length,
    bytes_utf8: Buffer.byteLength(text, 'utf8'),
    counting_rules: COUNTING_RULES,
  };
}
