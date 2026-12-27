/**
 * Normalizes WhatsApp JIDs and phone numbers into a consistent canonical identity
 * (e.g. `+34 612-345-678`, `34612345678@s.whatsapp.net`, `34612345678:12@s.whatsapp.net` -> `34612345678`).
 * LID identifiers (`123456@lid`) keep their `@lid` suffix with device suffixes stripped.
 */
export function normalizeWhatsAppId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.toLowerCase().endsWith("@lid")) {
    return trimmed.replace(/:\d+(?=@lid$)/i, "");
  }
  const withoutDomain = trimmed.replace(/@(s\.whatsapp\.net|c\.us)$/i, "");
  const withoutDevice = withoutDomain.replace(/:\d+$/, "");
  const digitsOnly = withoutDevice.replace(/[\s+-]/g, "");
  return /^\d+$/.test(digitsOnly) ? digitsOnly : withoutDevice;
}

export function isImageExtension(filePath: string): boolean {
  return /\.(png|jpe?g|webp|gif)$/i.test(filePath);
}

export function inferWhatsAppExtension(mimetype?: string | null, fallbackName?: string | null): string {
  if (fallbackName && fallbackName.includes(".")) {
    const ext = fallbackName.slice(fallbackName.lastIndexOf(".")).replace(/[^a-zA-Z0-9.]/g, "");
    if (ext.length > 1 && ext.length <= 12) return ext;
  }
  const normalized = (mimetype ?? "").split(";")[0]?.trim().toLowerCase();
  const map: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "audio/ogg": ".ogg",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "video/mp4": ".mp4",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
    "text/csv": ".csv",
    "application/json": ".json",
  };
  return (normalized && map[normalized]) || ".bin";
}
