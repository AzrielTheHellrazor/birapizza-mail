/** A JMAP method-level error (RFC 8620 section 3.6.2), returned as an `error` invocation. */
export class MethodError extends Error {
  constructor(
    readonly type: string,
    description?: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(description ?? type)
  }

  toJSON(): Record<string, unknown> {
    return {
      type: this.type,
      ...(this.message !== this.type ? { description: this.message } : {}),
      ...this.extra,
    }
  }
}

export const invalidArguments = (description: string) =>
  new MethodError('invalidArguments', description)

/** A request-level error (RFC 8620 section 3.6.1), sent as an RFC 7807 problem document. */
export class RequestError extends Error {
  constructor(
    readonly type: string,
    readonly status: number,
    detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail)
  }

  toJSON(): Record<string, unknown> {
    return {
      type: `urn:ietf:params:jmap:error:${this.type}`,
      status: this.status,
      detail: this.message,
      ...this.extra,
    }
  }
}
