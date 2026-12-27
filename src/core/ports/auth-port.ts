import type { Principal } from "../domain/auth.js";
import type { IncomingMessage } from "../domain/message.js";

/** Driven Port authenticating inbound senders and resolving their isolated Principal policy. */
export interface AuthPolicyPort {
  authorize(message: IncomingMessage): Principal | null;
  getPrincipalById?(principalId: string): Principal | null;
}
