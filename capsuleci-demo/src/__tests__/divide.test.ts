import { sum } from '../divide';

test('sum two numbers', () => {
  expect(sum(10, 2)).toBe(12);
});

test('sum with negatives', () => {
  expect(sum(15, -3)).toBe(12);
});
