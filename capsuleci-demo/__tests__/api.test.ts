/**
 * API Tests - Basic functionality
 */

import { getUserById, getAllUsers, isAdmin, getUserEmail } from '../src/api';

describe('User API', () => {
  describe('getUserById', () => {
    it('should return user when ID exists', () => {
      const user = getUserById('1');
      
      expect(user).not.toBeNull();
      expect(user?.name).toBe('Alice Johnson');
      expect(user?.email).toBe('alice@example.com');
    });

    it('should return null when ID does not exist', () => {
      const user = getUserById('999');
      
      expect(user).toBeNull();
    });

    it('should return correct user for ID 2', () => {
      const user = getUserById('2');
      
      expect(user?.name).toBe('Bob Smith');
      expect(user?.role).toBe('user');
    });

    it('should return user with all fields', () => {
      const user = getUserById('1');
      
      expect(user).toHaveProperty('id');
      expect(user).toHaveProperty('name');
      expect(user).toHaveProperty('email');
      expect(user).toHaveProperty('role');
      expect(user).toHaveProperty('createdAt');
    });
  });

  describe('getAllUsers', () => {
    it('should return all users', () => {
      const users = getAllUsers();
      
      expect(users).toHaveLength(3);
      expect(users[0].name).toBe('Alice Johnson');
      expect(users[1].name).toBe('Bob Smith');
      expect(users[2].name).toBe('Carol White');
    });

    it('should return array of User objects', () => {
      const users = getAllUsers();
      
      users.forEach(user => {
        expect(user).toHaveProperty('id');
        expect(user).toHaveProperty('name');
        expect(user).toHaveProperty('email');
      });
    });
  });

  describe('isAdmin', () => {
    it('should return true for admin user', () => {
      expect(isAdmin('1')).toBe(true);
    });

    it('should return false for non-admin user', () => {
      expect(isAdmin('2')).toBe(false);
      expect(isAdmin('3')).toBe(false);
    });

    it('should return false for non-existent user', () => {
      expect(isAdmin('999')).toBe(false);
    });
  });

  describe('getUserEmail', () => {
    it('should return email for existing user', () => {
      expect(getUserEmail('1')).toBe('alice@example.com');
      expect(getUserEmail('2')).toBe('bob@example.com');
    });

    it('should return null for non-existent user', () => {
      expect(getUserEmail('999')).toBeNull();
    });
  });
});
