export type OnboardingStatus = 'pending' | 'completed' | 'expired';

export function onboardingStatus(
  auth: { completed?: boolean; expired?: boolean; expirationDate?: Date | string | null },
  now: number = Date.now(),
): OnboardingStatus {
  if (auth.completed) return 'completed';
  const isExpired = auth.expired || (!!auth.expirationDate && new Date(auth.expirationDate).getTime() < now);
  return isExpired ? 'expired' : 'pending';
}
