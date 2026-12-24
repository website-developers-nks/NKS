import { Schema, model, Document, Types } from 'mongoose';

export interface UserGroupField {
  key: string;
  label: string;
}

export interface IUserGroup extends Document {
  name: string;
  description?: string;
  members: Types.ObjectId[];
  fields: UserGroupField[];
  memberValues: Map<string, Map<string, string>>;
  createdBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const UserGroupSchema = new Schema<IUserGroup>(
  {
    name: { type: String, required: true, unique: true, trim: true },
    description: { type: String, trim: true },
    members: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [], index: true },
    fields: {
      type: [new Schema<UserGroupField>({ key: { type: String, required: true }, label: { type: String, required: true } }, { _id: false })],
      default: [],
    },
    memberValues: { type: Map, of: { type: Map, of: String }, default: {} },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

export const UserGroup = model<IUserGroup>('UserGroup', UserGroupSchema);
