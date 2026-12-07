export type LarkTokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  refreshExpiresAt?: number;
};
export type LarkIdentity = { openId: string; tenantKey: string; name?: string };
export type DocumentResult = {
  documentId: string;
  type: 'docx';
  title: string;
  content: string;
  truncated: boolean;
};
export interface DocsLarkClient {
  authorizationUrl(state: string, codeChallenge: string): string;
  exchangeCode(code: string, codeVerifier: string): Promise<LarkTokens>;
  refreshTokens(tokens: LarkTokens): Promise<LarkTokens>;
  identity(tokens: LarkTokens): Promise<LarkIdentity>;
  readDocument(tokens: LarkTokens, input: { url: string; maxChars?: number }): Promise<DocumentResult>;
}
export type DocsServiceConfig = {
  publicUrl: URL;
  resourceUrl: URL;
  host: string;
  port: number;
  statePath: string;
  encryptionKey: Buffer;
  domain: 'lark' | 'feishu';
  allowedTenantKeys: Set<string>;
  bootstrapOpenIds: Set<string>;
  allowedRedirectOrigins: Set<string>;
  allowedMetadataOrigins: Set<string>;
};
