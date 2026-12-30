import { Schema, model, Document, Types } from 'mongoose';

export enum CvStatus {
  New = 'new',
  Reviewed = 'reviewed',
  Shortlisted = 'shortlisted',
  Rejected = 'rejected',
}

export interface CvFile {
  path: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
}

export interface ICvSubmission extends Document {
  name: string;
  email: string;
  phone?: string;
  role?: string;
  college: string;
  cgpa: number;
  linkedin?: string;
  message?: string;
  file?: CvFile;
  belowCutoff: boolean;
  emailed: boolean;
  status: CvStatus;
  statusChangedBy?: Types.ObjectId;
  statusChangedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const CvFileSchema = new Schema<CvFile>(
  {
    path: { type: String, required: true },
    originalName: { type: String, required: true },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
  },
  { _id: false },
);

const CvSubmissionSchema = new Schema<ICvSubmission>(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    phone: { type: String, trim: true },
    role: { type: String, trim: true },
    college: { type: String, required: true, trim: true },
    cgpa: { type: Number, required: true },
    linkedin: { type: String, trim: true },
    message: { type: String },
    file: { type: CvFileSchema },
    belowCutoff: { type: Boolean, default: false },
    emailed: { type: Boolean, default: false },
    status: { type: String, enum: Object.values(CvStatus), default: CvStatus.New, required: true },
    statusChangedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    statusChangedAt: { type: Date },
  },
  { timestamps: true },
);

CvSubmissionSchema.index({ belowCutoff: 1, createdAt: -1 });
CvSubmissionSchema.index({ status: 1, createdAt: -1 });
CvSubmissionSchema.index({ email: 1 });

export const CvSubmission = model<ICvSubmission>('CvSubmission', CvSubmissionSchema);
