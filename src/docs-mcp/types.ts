export type LarkTokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  refreshExpiresAt?: number;
  scopes?: string[];
};
export type LarkIdentity = { openId: string; tenantKey: string; name?: string };
export type SheetTarget = { spreadsheetToken: string; sheetId: string; blockId?: string; revisionId: number };
export type SheetUpdate = Omit<SheetTarget, 'revisionId'> & {
  url: string; range: string; expectedRevision: number; values: (string | number | boolean)[][];
};
export type SheetUpdateResult = { sheetId: string; range: string; updatedCells: number; revisionId?: number };
export type DocumentResult = {
  documentId: string;
  type: 'docx' | 'sheet';
  title: string;
  content: string;
  truncated: boolean;
  sheets?: SheetTarget[];
};
export type CreatedDocument = { documentId: string; title: string; revisionId: number };
export type DocumentBlocks = {
  documentId: string; revisionId: number;
  items: Array<{ blockId: string; blockType: number; text?: string; textComplete?: boolean }>;
  hasMore: boolean; pageToken?: string;
};
export type AppendedDocument = { documentId: string; revisionId: number; blockIds: string[] };
export type UpdatedDocumentBlock = { documentId: string; revisionId: number; blockId: string };
export interface DocsLarkClient {
  authorizationUrl(state: string, codeChallenge: string, scopes?: string[]): string;
  exchangeCode(code: string, codeVerifier: string): Promise<LarkTokens>;
  refreshTokens(tokens: LarkTokens): Promise<LarkTokens>;
  identity(tokens: LarkTokens): Promise<LarkIdentity>;
  readDocument(tokens: LarkTokens, input: { url: string; maxChars?: number }): Promise<DocumentResult>;
  updateSheetRange(tokens: LarkTokens, input: SheetUpdate): Promise<SheetUpdateResult>;
  createDocument(tokens: LarkTokens, input: { title: string; folderToken?: string }): Promise<CreatedDocument>;
  getDocumentBlocks(tokens: LarkTokens, input: { document: string; pageToken?: string; revisionId?: number }): Promise<DocumentBlocks>;
  appendDocument(tokens: LarkTokens, input: { document: string; text: string; expectedRevision?: number }): Promise<AppendedDocument>;
  updateDocumentBlock(tokens: LarkTokens, input: { document: string; blockId: string; text: string; expectedRevision: number }): Promise<UpdatedDocumentBlock>;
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
