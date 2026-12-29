import { Schema, model, Document } from 'mongoose';

export interface IMcpClient extends Document {
  clientId: string;
  clientSecretHash?: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: string;
  metadata: Record<string, unknown>;
  hasGrant: boolean;
  lastUsedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const UNUSED_CLIENT_TTL_SECONDS = 30 * 24 * 60 * 60;

const McpClientSchema = new Schema<IMcpClient>(
  {
    clientId: { type: String, required: true, unique: true },
    clientSecretHash: { type: String },
    clientName: { type: String, required: true, trim: true },
    redirectUris: { type: [String], default: [] },
    tokenEndpointAuthMethod: { type: String, required: true, default: 'none' },
    metadata: { type: Schema.Types.Mixed, default: {} },
    hasGrant: { type: Boolean, default: false },
    lastUsedAt: { type: Date },
  },
  { timestamps: true },
);

McpClientSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: UNUSED_CLIENT_TTL_SECONDS, partialFilterExpression: { hasGrant: false } },
);

export const McpClient = model<IMcpClient>('McpClient', McpClientSchema);
