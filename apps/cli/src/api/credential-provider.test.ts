import { describe, expect, it } from "vitest";

import { AnonymousCredentialProvider } from "./credential-provider.js";

describe("AnonymousCredentialProvider", () => {
  it("does not produce credentials", async () => {
    await expect(
      new AnonymousCredentialProvider().getCredential(
        new AbortController().signal,
      ),
    ).resolves.toBeNull();
  });
});
