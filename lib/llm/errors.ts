export type LlmErrorCode = "disabled" | "budget" | "refused" | "truncated" | "invalid_output";

/** Expected failures a feature can degrade on, e.g. by showing the card without its AI text. */
export class LlmError extends Error {
  constructor(
    readonly code: LlmErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LlmError";
  }
}
