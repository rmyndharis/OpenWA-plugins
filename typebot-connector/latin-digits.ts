// NOTE: intentionally duplicated per plugin (plugins ship as self-contained zips); keep both copies in
// sync. scripts/shared-copies.test.mjs fails the build when they drift.

/** `text` with the digits of every script (Arabic, Persian, Hindi, full width, ...) written as 0-9. */
export function latinDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (digit) => {
    // Unicode keeps the digits of a script in order from its zero, in runs of ten.
    let steps = 0;
    for (let code = digit.codePointAt(0)!; /\p{Nd}/u.test(String.fromCodePoint(code - 1)); code--) steps++;
    return String(steps % 10);
  });
}
