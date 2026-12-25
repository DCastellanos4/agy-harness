import type { ChannelId, IncomingMessage, OutgoingMessage, ReplyTarget } from "../domain/message.js";

/** Callback invoked by a Driving Adapter whenever a normalized inbound message arrives. */
export type MessageHandler = (message: IncomingMessage) => Promise<void>;

/** Driving Port implemented by every messaging channel (Telegram, Discord, WhatsApp, Gmail, CLI). */
export interface ChannelPort {
  readonly id: ChannelId;
  start(onMessage: MessageHandler): Promise<void>;
  stop(): Promise<void>;
  sendMessage(target: ReplyTarget, message: OutgoingMessage): Promise<void>;
  sendTyping?(target: ReplyTarget): Promise<void>;
}
