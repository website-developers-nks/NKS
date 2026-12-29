import { Schema, model, Document, Types } from 'mongoose';
import { IUser } from './user.model';

export type AdminAttachmentSource = 'dashboard' | 'mcp_link';

export interface IAdminAttachment extends Document {
  uploadedBy: Types.ObjectId | IUser;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  path: string;
  source: AdminAttachmentSource;
  uploadLink?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const AdminAttachmentSchema = new Schema<IAdminAttachment>(
  {
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    originalName: { type: String, required: true },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    path: { type: String, required: true },
    source: { type: String, enum: ['dashboard', 'mcp_link'], default: 'dashboard' },
    uploadLink: { type: Schema.Types.ObjectId, ref: 'McpUploadLink' },
  },
  { timestamps: true },
);

export const AdminAttachment = model<IAdminAttachment>('AdminAttachment', AdminAttachmentSchema);
