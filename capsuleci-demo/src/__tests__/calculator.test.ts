import { Calculator } from '../calculator';

test('calculator adds numbers', () => {
  const calc = new Calculator();
  expect(calc.add(5, 3)).toBe(8);
});

test('calculator subtracts numbers', () => {
  const calc = new Calculator();
  expect(calc.subtract(10, 4)).toBe(6);
});
