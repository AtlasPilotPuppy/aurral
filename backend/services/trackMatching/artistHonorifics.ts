// Titles written before the name of an Indian classical artist, and left out as often as they are put in: "Pt. Ravi Shankar", "Pandit
// Ravi Shankar" and "Ravi Shankar" are one artist. Only a leading title goes, never the last word of a name, and only titles that no band or
// stage name uses ("Dr. Dre" and "Mr. Probz" keep theirs).
const HONORIFICS = new Set([
  "pandit",
  "pandita",
  "pt",
  "ustad",
  "ustaad",
  "vidushi",
  "vidwan",
  "smt",
  "shrimati",
  "srimati",
  "shri",
  "shree",
  "sri",
  "begum",
]);

// Takes a normalized name: lowercase words separated by single spaces.
export function withoutHonorifics(normalizedName: string) {
  const words = normalizedName.split(" ");
  let start = 0;
  while (start < words.length - 1 && HONORIFICS.has(words[start] ?? "")) start += 1;
  return words.slice(start).join(" ");
}
