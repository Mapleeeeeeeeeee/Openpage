export class ApplicationStartupCancelledError extends Error {
  public constructor(options?: ErrorOptions) {
    super("Application was closed during startup", options);
    this.name = "ApplicationStartupCancelledError";
  }
}
