export function fetchUserProfile(id: string, config: { retries: number }) {
  // Wrong fix: Added console.log instead of fixing the test call
  console.log('Fetching user profile');
  return { id, name: 'Test User', retries: config.retries };
}