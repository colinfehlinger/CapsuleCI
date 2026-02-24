import { testAtomicDedup } from '../testAtomicDedup';

test('atomic dedup test', () => {
  testAtomicDedup(123, 'test', true); // Missing 3rd arg - will fail
});
