import { Schema, model, Document, Types, UpdateQuery } from 'mongoose';
import { IPermissionGroup } from './permission-group.model';

export interface IUser extends Document {
  email: string;
  firstName: string;
  lastName: string;
  isAdmin: boolean;
  permissionGroup?: Types.ObjectId | IPermissionGroup;
  passwordHash?: string;
  passwordChangedAt?: Date;
  mustChangePassword?: boolean;
  lastLoginAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  profile?: string;
  authKey?: string;
}

const UserSchema = new Schema<IUser>(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, required: true, trim: true },
    isAdmin: { type: Boolean, default:false, required: true },
    permissionGroup: { type: Schema.Types.ObjectId, ref: 'PermissionGroup' },
    passwordHash: { type: String },
    passwordChangedAt: { type: Date },
    mustChangePassword: { type: Boolean, default: false },
    lastLoginAt: { type: Date },
    authKey: { type:String }
  },
  { timestamps: true },
);

const pendingDemotions = new WeakMap<object, Types.ObjectId[]>();

async function revokeAiAccess(adminIds: Types.ObjectId[]): Promise<void> {
  if (!adminIds.length) return;
  const { revokeAllGrantsForAdmin } = await import('../../services/admin/ai-grants.service');
  for (const adminId of adminIds) {
    await revokeAllGrantsForAdmin(adminId, { label: 'System (admin access removed)' }, 'admin_removed');
  }
}

function demotesAdmin(update: UpdateQuery<IUser> | null): boolean {
  if (!update || Array.isArray(update)) return false;
  return update.isAdmin === false || update.$set?.isAdmin === false;
}

UserSchema.pre('save', function () {
  this.$locals.revokeAiAccess = !this.isNew && this.isModified('isAdmin') && !this.isAdmin;
});

UserSchema.post('save', async function () {
  if (!this.$locals.revokeAiAccess) return;
  this.$locals.revokeAiAccess = false;
  await revokeAiAccess([this._id as Types.ObjectId]);
});

UserSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate'], async function () {
  if (!demotesAdmin(this.getUpdate() as UpdateQuery<IUser> | null)) return;
  const admins = await this.model.find({ ...this.getFilter(), isAdmin: true }, { _id: 1 }).lean();
  if (admins.length) pendingDemotions.set(this, admins.map((admin) => admin._id as Types.ObjectId));
});

UserSchema.post(['updateOne', 'updateMany', 'findOneAndUpdate'], async function () {
  const adminIds = pendingDemotions.get(this);
  if (!adminIds) return;
  pendingDemotions.delete(this);
  await revokeAiAccess(adminIds);
});

export const User = model<IUser>('User', UserSchema);
