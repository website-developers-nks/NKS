import { Schema, model, Document } from 'mongoose';

export interface IMcpUsage extends Document {
  key: string;
  count: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const McpUsageSchema = new Schema<IMcpUsage>(
  {
    key: { type: String, required: true, unique: true },
    count: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

McpUsageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpUsage = model<IMcpUsage>('McpUsage', McpUsageSchema);
