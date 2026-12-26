import { describe, expect, it } from 'vitest';
import { mentionsTests, scorePathRelevance } from '../src/search/query-utils';

describe('test intent detection in natural-language queries', () => {
  it.each([
    ['inspect the latest cache behavior in Tester', false],
    ['find tests for cache behavior', true],
    ['compare Vitest and Jest coverage', true],
    ['follow the unittest helper', true],
  ])('classifies %j as test intent: %s', (query, expected) => {
    expect(mentionsTests(query)).toBe(expected);
  });

  it('keeps incidental substrings from making a test file outrank the matching implementation', () => {
    const query = 'inspect latest cache behavior in Tester';
    expect(scorePathRelevance('src/inspect-latest-cache.ts', query))
      .toBeGreaterThan(scorePathRelevance('src/inspect-latest-cache.test.ts', query));
  });
});
