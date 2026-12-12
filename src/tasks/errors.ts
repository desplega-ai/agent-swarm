export class TaskCreationBlockedError extends Error {
  constructor(
    readonly reason: string,
    readonly extension: { id: string; name: string },
  ) {
    super(reason);
    this.name = "TaskCreationBlockedError";
  }
}

/** Routing requirements deny the requested task assignment. */
export class TaskRoutingAuthorizationError extends Error {
  override name = "TaskRoutingAuthorizationError";
}

/** Expected native execution-policy rejection; recovery must not treat it as an outage. */
export class NativeOpencodePolicyError extends Error {
  override name = "NativeOpencodePolicyError";
}

/** Native resume cannot discard an attempt that may still have external effects. */
export class NativeOpencodeSessionActiveError extends Error {
  override name = "NativeOpencodeSessionActiveError";
  constructor() {
    super(
      "Native OpenCode task still has an active session; stop its host and acknowledge session cleanup before resuming",
    );
  }
}

/** Prerequisite tasks in `dependsOn` failed creation-time validation. */
export class TaskDependencyValidationError extends Error {
  override name = "TaskDependencyValidationError";
}
