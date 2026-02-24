import { fetchUserById } from '../userApi';

test('gets user by id', () => {
  const user = fetchUserById('1');
  expect(user?.id).toBe('1');
});
