/**
 * The search of the inbox, for the server and for the page. Capitals do not count, accents do.
 */

/** The server looks for each word on its own: more of them cost time, and find nothing better. */
const MAX_WORDS = 10;

/** The first words of a search: letters and digits that stand together, in lower case. */
export const searchWords = (search: string): string[] =>
  [...new Set(search.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu))].slice(0, MAX_WORDS);

/** Finds a word of a search at the start of a word. Needs the flag `u`. */
export const wordPattern = (word: string) => `(?<![\\p{L}\\p{N}\\p{M}])${word}`;

/**
 * Whether each word is at the start of a word in one of the texts, or is the number of one of the
 * pull requests and issues in `refs`, such as `github|acme/shop#12`.
 */
export function hasWords(
  words: readonly string[],
  texts: readonly (string | null | undefined)[],
  refs: readonly string[] = [],
): boolean {
  const text = texts.join("\n").toLowerCase();
  return words.every(
    (word) =>
      refs.some((ref) => ref.endsWith(`#${word}`)) || new RegExp(wordPattern(word), "u").test(text),
  );
}
