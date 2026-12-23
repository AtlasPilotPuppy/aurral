import { dualScriptRenditions, hasNonLatinLetter } from "./titleText.ts";

const OTHER_SCRIPT_RUNS =
  /[[\p{L}\p{M}]--[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]]+/gv;
const LATIN_RUNS = /\p{Script=Latin}+/gu;

function tidyRendition(value: string) {
  return value
    .replace(/[([{]\s*[)\]}]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[\s,;:|/\-–—·•.]+|[\s,;:|/\-–—·•]+$/gu, "");
}

// Numbers and punctuation belong to the word they follow ("Geet 1 गीत 1" is
// "Geet 1" and "गीत 1"), so a word with no letters goes with the one before it.
function splitScripts(part: string) {
  const latin: string[] = [];
  const other: string[] = [];
  let last: string[] | null = null;
  let pending: string[] = [];
  for (const word of part.split(/\s+/u).filter(Boolean)) {
    const latinWord = word.replace(OTHER_SCRIPT_RUNS, " ");
    const otherWord = word.replace(LATIN_RUNS, " ");
    const hasLatin = /\p{Script=Latin}/u.test(latinWord);
    const hasOther = hasNonLatinLetter(otherWord);
    if (!hasLatin && !hasOther) {
      (last ?? pending).push(word);
      continue;
    }
    if (hasLatin) latin.push(...pending.splice(0), latinWord);
    if (hasOther) other.push(...pending.splice(0), otherWord);
    // A word in both scripts belongs to neither run, so the words that follow wait for one that does.
    if (hasLatin === hasOther) {
      last = null;
      pending = [];
    } else {
      last = hasLatin ? latin : other;
    }
  }
  return { latin: tidyRendition(latin.join(" ")), other: tidyRendition(other.join(" ")) };
}

// "Manoj Bub : मनोज बुब : KrishnYog" credits one performer in two scripts, and
// "Geet Govind - Mangal Geet गीत गोविन्द - मंगल गीत" names one song. A file is
// tagged in only one of them, so a mixed text also stands for its Latin parts
// and for its other-script parts. Text in one script is its only rendition.
// Pass a title or credit already stripped of guests and version tags, so those
// never become a rendition of their own.
function scriptRenditions(value: string | null | undefined) {
  const text = String(value || "").trim();
  if (!text) return [];
  if (!/\p{Script=Latin}/u.test(text) || !hasNonLatinLetter(text)) return [text];
  const parts = text.split(/\s+[:|–—-]\s+/u).map(splitScripts);
  const latin = parts.map((part) => part.latin).filter((part) => /\p{Script=Latin}/u.test(part));
  const other = parts.map((part) => part.other).filter(hasNonLatinLetter);
  return [...new Set([text, latin.join(" - "), ...latin, other.join(" - "), ...other])].filter(
    Boolean,
  );
}

// The single-script readings a mixed title or credit also stands for: the paired spellings upstream reads, and the Latin and
// other-script runs of texts it leaves whole, such as colon-separated credits and titles that keep their numbers.
export const mixedRenditions = (value: string) => {
  // A title whose only Latin words are bracketed ("別の曲 (Part 2)") has no Latin spelling, only a qualifier.
  const unbracketed = value.replace(/[([{][^)\]}]*[)\]}]/gu, " ");
  const runs = /\p{Script=Latin}/u.test(unbracketed) ? scriptRenditions(value).slice(1) : [];
  return [...new Set([...dualScriptRenditions(value), ...runs])];
};
