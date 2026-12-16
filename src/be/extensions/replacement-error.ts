export class ReplacedAssetError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422,
  ) {
    super(message);
    this.name = "ReplacedAssetError";
  }
}

// A storage or validation exception can contain the live content or the recovery copy.
export function restoreFailure(error: unknown) {
  if (!(error instanceof ReplacedAssetError)) {
    return { status: 500, message: "The server could not restore the asset." };
  }
  return {
    status: error.status,
    message:
      error.status === 409
        ? `${error.message} Request a fresh review through the system review task.`
        : error.message,
  };
}
