import readline from "node:readline";
import type { OutgoingMessage, ReplyTarget } from "../../core/domain/message.js";
import type { ChannelPort, MessageHandler } from "../../core/ports/channel-port.js";

export interface CliReplAdapterOptions {
  readonly threadId?: string;
  readonly promptLabel?: string;
}

/**
 * Local terminal REPL Driving Adapter implementing ChannelPort.
 * Enables instant offline end-to-end interaction and local testing without external tokens.
 */
export class CliReplAdapter implements ChannelPort {
  readonly id = "cli" as const;
  private rl: readline.Interface | null = null;
  private readonly threadId: string;
  private readonly promptLabel: string;
  private seq = 0;

  constructor(options: CliReplAdapterOptions = {}) {
    this.threadId = options.threadId ?? "local";
    this.promptLabel = options.promptLabel ?? "you> ";
  }

  async start(onMessage: MessageHandler): Promise<void> {
    if (this.rl) return;

    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: this.promptLabel,
    });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        this.rl?.prompt();
        return;
      }

      this.seq += 1;
      void onMessage({
        id: `cli-${this.seq}`,
        target: { channel: "cli", threadId: this.threadId },
        senderId: "local-owner",
        senderName: "local-owner",
        text: trimmed,
        receivedAt: new Date(),
      }).finally(() => {
        this.rl?.prompt();
      });
    });

    this.rl.prompt();
  }

  async stop(): Promise<void> {
    this.rl?.close();
    this.rl = null;
  }

  async sendMessage(_target: ReplyTarget, message: OutgoingMessage): Promise<void> {
    process.stdout.write(`\nagent>\n${message.text}\n`);
    for (const att of message.attachments ?? []) {
      process.stdout.write(`[attachment] ${att.path}\n`);
    }
    process.stdout.write("\n");
  }
}
