import { expect, it } from 'vitest';
import { newRepositoryPath } from '../src/web/repositoryPath.js';

it('derives new repository paths from the chosen parent and current short name', () => {
  expect(newRepositoryPath('/work', 'web')).toBe('/work/web');
  expect(newRepositoryPath('/work/', 'api')).toBe('/work/api');
  expect(newRepositoryPath('/', 'web')).toBe('/web');
  expect(newRepositoryPath('/work', '')).toBe('/work');
  expect(newRepositoryPath('C:\\work', 'web')).toBe('C:\\work\\web');
  expect(newRepositoryPath('C:\\', 'web')).toBe('C:\\web');
});
