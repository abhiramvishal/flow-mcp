/** An error with a stable code the calling agent can branch on. */
export class FlowError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}
