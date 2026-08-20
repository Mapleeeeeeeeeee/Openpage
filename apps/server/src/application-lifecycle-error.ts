export class ApplicationStartupCancelledError extends Error {
  public constructor(options?: ErrorOptions) {
    super("Application was closed during startup", options);
    this.name = "ApplicationStartupCancelledError";
  }
}

export class ApplicationLifecycleError extends AggregateError {
  public constructor(
    readonly phase: "startup-cleanup" | "shutdown",
    readonly primary: unknown | null,
    cleanupErrors: readonly unknown[],
  ) {
    super(
      primary === null ? cleanupErrors : [primary, ...cleanupErrors],
      phase === "shutdown"
        ? "Application shutdown failed"
        : "Application startup failed and cleanup also failed",
      primary === null ? undefined : { cause: primary },
    );
    this.name = "ApplicationLifecycleError";
  }
}
