import { Schema, model, Document, Types } from 'mongoose';

export interface IMcpUploadLink extends Document {
  admin: Types.ObjectId;
  grant: Types.ObjectId;
  clientName: string;
  purpose?: string;
  tokenHash: string;
  expiresAt: Date;
  filesUploaded: number;
  createdAt: Date;
  updatedAt: Date;
}

const McpUploadLinkSchema = new Schema<IMcpUploadLink>(
  {
    admin: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    grant: { type: Schema.Types.ObjectId, ref: 'McpGrant', required: true },
    clientName: { type: String, required: true },
    purpose: { type: String },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    filesUploaded: { type: Number, default: 0 },
  },
  { timestamps: true },
);

McpUploadLinkSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

export const McpUploadLink = model<IMcpUploadLink>('McpUploadLink', McpUploadLinkSchema);
