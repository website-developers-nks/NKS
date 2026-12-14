const VERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';

let warnedSkipping = false;

export async function verifyRecaptcha(token: string | undefined, remoteIp?: string): Promise<boolean> {
  const secret = process.env.RECAPTCHA_SECRET_KEY;

  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[recaptcha] RECAPTCHA_SECRET_KEY is not set - rejecting submission.');
      return false;
    }
    if (!warnedSkipping) {
      console.warn('[recaptcha] RECAPTCHA_SECRET_KEY not set - skipping verification (non-production).');
      warnedSkipping = true;
    }
    return true;
  }

  if (!token || typeof token !== 'string') return false;

  try {
    const res = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token, ...(remoteIp ? { remoteip: remoteIp } : {}) }),
    });
    const body = await res.json().catch(() => ({})) as { success?: boolean };
    return body.success === true;
  } catch (err) {
    console.error('[recaptcha] verification request failed', err);
    return false;
  }
}
