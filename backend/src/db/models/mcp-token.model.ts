import { Schema, model, Document, Types } from 'mongoose';

export type McpTokenKind = 'access' | 'refresh';

export interface IMcpToken extends Document {
  hash: string;
  kind: McpTokenKind;
  grant: Types.ObjectId;
  admin: Types.ObjectId;
  clientId: string;
  scopes: string[];
  resource: string;
  familyId: string;
  expiresAt: Date;
  revokedAt?: Date;
  rotatedAt?: Date;
  graceResponse?: string;
  graceUntil?: Date;
  lastUsedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const McpTokenSchema = new Schema<IMcpToken>(
  {
    hash: { type: String, required: true, unique: true },
    kind: { type: String, enum: ['access', 'refresh'], required: true },
    grant: { type: Schema.Types.ObjectId, ref: 'McpGrant', required: true, index: true },
    admin: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    clientId: { type: String, required: true },
    scopes: { type: [String], default: [] },
    resource: { type: String, required: true },
    familyId: { type: String, required: true, index: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date },
    rotatedAt: { type: Date },
    graceResponse: { type: String },
    graceUntil: { type: Date },
    lastUsedAt: { type: Date },
  },
  { timestamps: true },
);

McpTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpToken = model<IMcpToken>('McpToken', McpTokenSchema);
