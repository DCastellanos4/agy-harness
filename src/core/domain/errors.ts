/** Error thrown when the agent executable cannot be located or launched. */
export class AgentBinaryNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentBinaryNotFoundError";
  }
}

/** Error thrown when the underlying agent requires interactive authentication. */
export class AgentAuthRequiredError extends Error {
  constructor(message = "Agent CLI requires authentication. Run `agy` interactively to log in.") {
    super(message);
    this.name = "AgentAuthRequiredError";
  }
}

/** Error thrown when the underlying provider hits a rate limit or quota exhaustion. */
export class AgentRateLimitError extends Error {
  constructor(
    message: string,
    public readonly retryAfter?: string,
  ) {
    super(message);
    this.name = "AgentRateLimitError";
  }
}

/** Error thrown when an existing conversation ID can no longer be resumed. */
export class AgentSessionUnrecoverableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentSessionUnrecoverableError";
  }
}

/** Error thrown for general agent execution or cancellation failures. */
export class AgentExecutionError extends Error {
  constructor(
    message: string,
    public readonly exitCode?: number | null,
  ) {
    super(message);
    this.name = "AgentExecutionError";
  }
}
