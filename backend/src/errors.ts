type ApiErrorStatus = 400 | 401 | 403 | 404 | 409 | 411 | 413 | 429 | 502 | 503

export class ApiError extends Error {
  readonly status: ApiErrorStatus
  readonly code: string

  constructor(status: ApiErrorStatus, code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.status = status
    this.code = code
  }
}
