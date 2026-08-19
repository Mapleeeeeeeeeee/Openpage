import { CliError } from "../cli-error.js";

export const DEFAULT_API_URL = "http://localhost:3000";
export const API_URL_ENVIRONMENT_VARIABLE = "PAGE_API_URL";

export type ApiUrlSource = "command" | "environment" | "user" | "default";

export interface ResolvedApiUrl {
  value: string;
  source: ApiUrlSource;
}

export function normalizeApiUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch (error) {
    throw invalidApiUrl(input, error);
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw invalidApiUrl(input);
  }

  return url.origin;
}

export function resolveApiUrl(options: {
  commandValue?: string;
  environment: NodeJS.ProcessEnv;
  userValue: string | null;
}): ResolvedApiUrl {
  if (options.commandValue !== undefined) {
    return {
      value: normalizeApiUrl(options.commandValue),
      source: "command",
    };
  }

  if (Object.hasOwn(options.environment, API_URL_ENVIRONMENT_VARIABLE)) {
    const environmentValue =
      options.environment[API_URL_ENVIRONMENT_VARIABLE] ?? "";
    if (environmentValue === "") {
      throw invalidApiUrl(environmentValue);
    }
    return {
      value: normalizeApiUrl(environmentValue),
      source: "environment",
    };
  }

  if (options.userValue !== null) {
    return { value: normalizeApiUrl(options.userValue), source: "user" };
  }

  return { value: DEFAULT_API_URL, source: "default" };
}

function invalidApiUrl(input: string, cause?: unknown): CliError {
  return new CliError(
    2,
    "INVALID_API_URL",
    "API URL must be an HTTP or HTTPS origin without credentials, path, query, or fragment.",
    { value: input },
    cause === undefined ? undefined : { cause },
  );
}
