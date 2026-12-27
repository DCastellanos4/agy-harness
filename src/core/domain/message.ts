/** Supported communication channel identifiers (extensible for future adapters). */
export type ChannelId = "cli" | "telegram" | "discord" | "whatsapp" | "gmail" | (string & {});

/** Routing coordinates used to send replies back to the exact origin thread. */
export interface ReplyTarget {
  readonly channel: ChannelId;
  readonly threadId: string;
  readonly replyToMessageId?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

/** Normalized inbound message delivered by any Driving Adapter to the core harness. */
export interface IncomingMessage {
  readonly id: string;
  readonly target: ReplyTarget;
  readonly senderId: string;
  readonly senderName?: string;
  readonly text: string;
  /** Optional lazy resolver invoked only after authorization succeeds (avoids downloading attachments from strangers). */
  readonly resolveText?: () => Promise<string | null>;
  readonly receivedAt: Date;
}

/** Local file attachment delivered back to the user on the originating channel. */
export interface OutgoingAttachment {
  readonly path: string;
  readonly caption?: string;
}

/** Normalized outbound reply delivered back through the originating ChannelPort. */
export interface OutgoingMessage {
  readonly text: string;
  readonly parseMode?: "plain" | "markdown";
  readonly attachments?: readonly OutgoingAttachment[];
}

/** Builds a stable composite key isolating state per channel and thread. */
export function toThreadKey(target: Pick<ReplyTarget, "channel" | "threadId">): string {
  return `${target.channel}:${target.threadId}`;
}
