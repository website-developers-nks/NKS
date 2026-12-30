import { Schema, model, Document, Types } from 'mongoose';

export interface IMcpAuthCode extends Document {
  codeHash: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource?: string;
  scopes: string[];
  grant: Types.ObjectId;
  admin: Types.ObjectId;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const McpAuthCodeSchema = new Schema<IMcpAuthCode>(
  {
    codeHash: { type: String, required: true, unique: true },
    clientId: { type: String, required: true },
    redirectUri: { type: String, required: true },
    codeChallenge: { type: String, required: true },
    resource: { type: String },
    scopes: { type: [String], default: [] },
    grant: { type: Schema.Types.ObjectId, ref: 'McpGrant', required: true },
    admin: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

McpAuthCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpAuthCode = model<IMcpAuthCode>('McpAuthCode', McpAuthCodeSchema);
