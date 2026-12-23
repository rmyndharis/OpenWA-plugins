// NOTE: intentionally duplicated per plugin (plugins ship as self-contained zips); keep every copy in
// sync. scripts/shared-copies.test.mjs fails the build when they drift.

/** `text` in lower case, with the dotted and the dotless i of a Turkish keyboard written as i: `toLowerCase`
 *  makes two characters of the capital with the dot, as of no other, and leaves the small one without it. Same length
 *  as `text`. */
export function foldCase(text: string): string {
  return text.replace(/\u0130/g, 'i').toLowerCase().replace(/\u0131/g, 'i');
}
