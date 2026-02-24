export function fetchUserById(id: string): User | null {
  const users: Record<string, User> = {
    '1': {
      id: '1',
      name: 'Alice Johnson',
      email: 'alice@example.com',
      role: 'admin',
      createdAt: new Date('2023-01-15'),
    },
  };
  return users[id] || null;
}

export interface User {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'user';
  createdAt: Date;
}
