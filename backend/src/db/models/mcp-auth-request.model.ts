import { Schema, model, Document, Types } from 'mongoose';

export interface IMcpAuthRequest extends Document {
  requestIdHash: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  state?: string;
  resource?: string;
  expiresAt: Date;
  usedAt?: Date;
  consentAdmin?: Types.ObjectId;
  consentSessionHash?: string;
  pendingLoginUser?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const McpAuthRequestSchema = new Schema<IMcpAuthRequest>(
  {
    requestIdHash: { type: String, required: true, unique: true },
    clientId: { type: String, required: true, index: true },
    redirectUri: { type: String, required: true },
    codeChallenge: { type: String, required: true },
    scopes: { type: [String], default: [] },
    state: { type: String },
    resource: { type: String },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date },
    consentAdmin: { type: Schema.Types.ObjectId, ref: 'User' },
    consentSessionHash: { type: String },
    pendingLoginUser: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

McpAuthRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpAuthRequest = model<IMcpAuthRequest>('McpAuthRequest', McpAuthRequestSchema);
