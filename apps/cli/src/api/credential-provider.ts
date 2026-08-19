export interface CredentialProvider {
  getCredential(
    signal: AbortSignal,
  ): Promise<{ scheme: "Bearer"; token: string } | null>;
}

export class AnonymousCredentialProvider implements CredentialProvider {
  async getCredential(
    _signal: AbortSignal,
  ): Promise<{ scheme: "Bearer"; token: string } | null> {
    return null;
  }
}
