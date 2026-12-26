import { chunkText } from "../shared/chunking.js";

const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

/**
 * Splits long replies into Telegram-safe chunks (<= 4096 chars),
 * preferring paragraph, newline, or whitespace boundaries.
 */
export function chunkTelegramMessage(
  text: string,
  maxLength = TELEGRAM_MAX_MESSAGE_LENGTH,
): string[] {
  return chunkText(text, maxLength);
}
