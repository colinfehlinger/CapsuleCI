import { testDedup } from '../testDedup';

test('test dedup', () => {
  testDedup('hello', 42, false); // Missing 3rd argument - will fail
});
