export const DEMO_SITE_IDENTITY = {
  name: "Publishing capability demo",
  slug: "demo",
} as const;

type DemoIdentityCandidate = {
  isSystem: boolean;
  name: string;
  slug: string;
};

export function isOwnedDemoSite(
  candidate: DemoIdentityCandidate,
): boolean {
  return (
    candidate.isSystem &&
    candidate.slug === DEMO_SITE_IDENTITY.slug &&
    candidate.name === DEMO_SITE_IDENTITY.name
  );
}
