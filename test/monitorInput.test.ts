import { expect, it } from 'vitest';
import { samplePaths, splitEndpoint } from '../frontend/components/monitorInput';

it('splits a pasted endpoint into request fields', () => {
  expect(splitEndpoint('https://api.example:8443/health?q=first+check')).toEqual({
    baseUrl:'https://api.example:8443', path:'/health', params:[{k:'q', v:'first check'}],
  });
  for (const input of ['https://u:p@api.example','https://api.example/?token=x','https://api.example/?q=1&q=2']) {
    expect(() => splitEndpoint(input)).toThrow();
  }
});

it('extracts JSON pointers from the first item without copying credentials or values', () => {
  expect(samplePaths('{"status":"UP","token":"secret","items":[{"a/b~":123},{"x":1}]}')).toEqual(['/status','/items/0/a~1b~0']);
  expect(() => samplePaths('not json')).toThrow();
});
