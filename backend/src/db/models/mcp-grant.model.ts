import { Schema, model, Document, Types } from 'mongoose';

export interface IMcpGrant extends Document {
  admin: Types.ObjectId;
  clientId: string;
  clientName: string;
  scopes: string[];
  revokedAt?: Date;
  revokedBy?: Types.ObjectId;
  lastUsedAt?: Date;
  expiresAt?: Date;
  duration?: string;
  createdAt: Date;
  updatedAt: Date;
}

const McpGrantSchema = new Schema<IMcpGrant>(
  {
    admin: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    clientId: { type: String, required: true },
    clientName: { type: String, required: true, trim: true },
    scopes: { type: [String], default: [] },
    revokedAt: { type: Date },
    revokedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    lastUsedAt: { type: Date },
    expiresAt: { type: Date },
    duration: { type: String },
  },
  { timestamps: true },
);

McpGrantSchema.index({ admin: 1, clientId: 1 }, { unique: true });

export const McpGrant = model<IMcpGrant>('McpGrant', McpGrantSchema);
