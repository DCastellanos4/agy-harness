/**
 * Splits long replies into channel-safe chunks (<= `maxLength` chars),
 * preferring paragraph, newline, or whitespace boundaries.
 */
export function chunkText(text: string, maxLength: number): string[] {
  const normalized = text.trim();
  if (!normalized) {
    return [""];
  }
  if (normalized.length <= maxLength) {
    return [normalized];
  }

  const chunks: string[] = [];
  let remaining = normalized;

  while (remaining.length > maxLength) {
    const slice = remaining.slice(0, maxLength);
    let splitAt = findBestSplitIndex(slice);
    if (splitAt <= 0) {
      splitAt = maxLength;
    }

    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

function findBestSplitIndex(slice: string): number {
  const minPreferred = Math.floor(slice.length * 0.5);
  const paragraphBreak = slice.lastIndexOf("\n\n");
  if (paragraphBreak >= minPreferred) return paragraphBreak;

  const lineBreak = slice.lastIndexOf("\n");
  if (lineBreak >= minPreferred) return lineBreak;

  const spaceBreak = slice.lastIndexOf(" ");
  if (spaceBreak >= minPreferred) return spaceBreak;

  return -1;
}
