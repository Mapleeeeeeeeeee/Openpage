import { siteIdSchema, slugSchema } from "@static-html-publishing/contracts";

import { CliError } from "../cli-error.js";

export type SiteTarget =
  | { kind: "site-id"; siteId: string }
  | {
      kind: "artifact-url";
      slug: string;
      origin: string;
      pathname: string;
    };

const ARTIFACT_PATH_PATTERN = /^\/s\/([^/]+)\/$/u;
const ENCODED_PATH_SEPARATOR_PATTERN = /%(?:2f|5c)/iu;

export function parseSiteTarget(input: string): SiteTarget {
  const siteIdResult = siteIdSchema.safeParse(input);
  if (siteIdResult.success) {
    return { kind: "site-id", siteId: siteIdResult.data };
  }

  let url: URL;
  try {
    url = new URL(input);
  } catch (error) {
    throw invalidTarget(input, error);
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw invalidTarget(input);
  }

  const pathMatch = ARTIFACT_PATH_PATTERN.exec(url.pathname);
  const encodedSlug = pathMatch?.[1];
  if (
    encodedSlug === undefined ||
    ENCODED_PATH_SEPARATOR_PATTERN.test(encodedSlug)
  ) {
    throw invalidTarget(input);
  }

  let slug: string;
  try {
    slug = decodeURIComponent(encodedSlug);
  } catch (error) {
    throw invalidTarget(input, error);
  }

  const slugResult = slugSchema.safeParse(slug);
  if (!slugResult.success) {
    throw invalidTarget(input, slugResult.error);
  }

  return {
    kind: "artifact-url",
    slug: slugResult.data,
    origin: url.origin,
    pathname: `/s/${encodeURIComponent(slugResult.data)}/`,
  };
}

function invalidTarget(input: string, cause?: unknown): CliError {
  return new CliError(
    2,
    "INVALID_SITE_TARGET",
    "Site target must be a UUID or an Artifact URL in the form /s/{slug}/.",
    { target: input },
    cause === undefined ? undefined : { cause },
  );
}
