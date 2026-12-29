import { Schema, model, Document, Types } from 'mongoose';

export interface IMcpConfirmation extends Document {
  tokenHash: string;
  admin: Types.ObjectId;
  grant: Types.ObjectId;
  tool: string;
  input: unknown;
  inputHash: string;
  expiresAt: Date;
  claimableUntil?: Date;
  usedAt?: Date;
  sentAt?: Date;
  result?: unknown;
  createdAt: Date;
  updatedAt: Date;
}

const McpConfirmationSchema = new Schema<IMcpConfirmation>(
  {
    tokenHash: { type: String, required: true, unique: true },
    admin: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    grant: { type: Schema.Types.ObjectId, ref: 'McpGrant', required: true },
    tool: { type: String, required: true },
    input: { type: Schema.Types.Mixed },
    inputHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    claimableUntil: { type: Date },
    usedAt: { type: Date },
    sentAt: { type: Date },
    result: { type: Schema.Types.Mixed },
  },
  { timestamps: true, minimize: false },
);

McpConfirmationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpConfirmation = model<IMcpConfirmation>('McpConfirmation', McpConfirmationSchema);
