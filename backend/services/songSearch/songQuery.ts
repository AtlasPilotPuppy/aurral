import { searchWords } from "../../../lib/searchText.ts";

const MAX_TERMS = 8;
const WORD_SPLIT = /[^\p{L}\p{N}\p{M}]+/u;

export type SongQuery = {
  terms: string[];
  words: string[];
  live: boolean;
};

export function parseSongQuery(text: string): SongQuery | null {
  const every = text.normalize("NFC").toLowerCase().split(WORD_SPLIT).filter(Boolean);
  const terms = every.filter((term) => term !== "live").slice(0, MAX_TERMS);
  const words = searchWords(text).filter((word) => word !== "live");
  if (terms.length < 2 || words.length < 2) return null;
  return { terms, words, live: terms.length < every.length };
}

export function wordCoverage(words: string[], ...texts: unknown[]) {
  if (words.length === 0) return 0;
  const present = new Set(texts.flatMap((text) => searchWords(text)));
  return words.filter((word) => present.has(word)).length / words.length;
}
