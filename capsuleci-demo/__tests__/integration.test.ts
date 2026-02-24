/**
 * Integration Tests - User workflows
 */

import { getUserById, getAllUsers, getUserEmail } from '../src/api';

describe('User Integration Tests', () => {
  describe('User workflow', () => {
    it('should retrieve user and check properties', () => {
      const user = getUserById('1');
      
      expect(user).toBeDefined();
      expect(user?.id).toBe('1');
      expect(user?.name).toBeTruthy();
    });

    it('should get user email through helper', () => {
      const userId = '2';
      const user = getUserById(userId);
      const email = getUserEmail(userId);
      
      expect(email).toBe(user?.email);
      expect(email).toBe('bob@example.com');
    });

    it('should handle multiple user lookups', () => {
      const user1 = getUserById('1');
      const user2 = getUserById('2');
      const user3 = getUserById('3');
      
      expect(user1?.id).toBe('1');
      expect(user2?.id).toBe('2');
      expect(user3?.id).toBe('3');
    });
  });

  describe('All users retrieval', () => {
    it('should get all users and verify count', () => {
      const allUsers = getAllUsers();
      
      expect(allUsers.length).toBe(3);
      
      const user1 = getUserById('1');
      expect(allUsers).toContainEqual(user1);
    });

    it('should verify all users exist individually', () => {
      const allUsers = getAllUsers();
      
      allUsers.forEach(user => {
        const individualUser = getUserById(user.id);
        expect(individualUser).toEqual(user);
      });
    });
  });

  describe('Edge cases', () => {
    it('should handle empty string ID', () => {
      const user = getUserById('');
      expect(user).toBeNull();
    });

    it('should consistently return same user data', () => {
      const user1 = getUserById('1');
      const user2 = getUserById('1');
      
      expect(user1).toEqual(user2);
    });
  });
});
