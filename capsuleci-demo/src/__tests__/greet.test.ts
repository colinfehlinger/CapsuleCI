import { greet } from '../greet';

test('greets with name and greeting', () => {
  expect(greet('Alice', 'Hello')).toBe('Hello, Alice!');
});

test('greets with different greeting', () => {
  expect(greet('Bob', 'Hi')).toBe('Hi, Bob!');
});
