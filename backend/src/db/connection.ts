import mongoose from 'mongoose';
import './models/user.model';
import './models/permission-group.model';
import './models/message-template.model';
import './models/scheduled-email.model';
import './models/email-log.model';
import './models/user-group.model';
import './models/sheet-config.model';
import './models/onboarding-auth.model';
import './models/otp.model';
import './models/doc.model';
import './models/onboarding-data.model';
import './models/notification.model';
import './models/rate-limit-hit.model';
import './models/audit-log.model';
import './models/mcp-client.model';
import './models/mcp-auth-request.model';
import './models/mcp-auth-code.model';
import './models/mcp-grant.model';
import './models/mcp-token.model';
import './models/mcp-confirmation.model';
import './models/mcp-usage.model';

let connected = false;

export async function connectDB(): Promise<void> {
  if (connected) return;

  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set in environment.');

  await mongoose.connect(uri);
  connected = true;
  console.log('[DB] Connected to MongoDB');
}
