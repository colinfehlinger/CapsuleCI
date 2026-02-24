/**
 * Auth Tests - Authorization checks
 */

import { getUserById, isAdmin } from '../src/api';

describe('User Authorization', () => {
  describe('Admin checks', () => {
    it('should identify admin user correctly', () => {
      const user = getUserById('1');
      expect(user?.role).toBe('admin');
      expect(isAdmin('1')).toBe(true);
    });

    it('should identify non-admin users', () => {
      const user2 = getUserById('2');
      const user3 = getUserById('3');
      
      expect(user2?.role).toBe('user');
      expect(user3?.role).toBe('user');
      expect(isAdmin('2')).toBe(false);
      expect(isAdmin('3')).toBe(false);
    });

    it('should handle missing users in auth checks', () => {
      const user = getUserById('999');
      expect(user).toBeNull();
      expect(isAdmin('999')).toBe(false);
    });
  });

  describe('User data validation', () => {
    it('should have valid email format', () => {
      const user = getUserById('1');
      expect(user?.email).toMatch(/@/);
      expect(user?.email).toContain('example.com');
    });

    it('should have non-empty names', () => {
      const users = ['1', '2', '3'].map(id => getUserById(id));
      
      users.forEach(user => {
        expect(user?.name).toBeTruthy();
        expect(user?.name.length).toBeGreaterThan(0);
      });
    });
  });
});
