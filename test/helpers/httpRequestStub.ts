/**
 * The stub behind every runtime HTTP request in tests. `test/setup.ts` replaces
 * `httpRequest` from `lib/utils/httpRequest.ts` with {@link httpRequestStub}, so
 * no runtime request reaches the wire. By default it answers 200 with an empty
 * JSON array. A spec sets its own answers with {@link stubHttpRequest}; setup
 * restores the default after every test.
 */
import type { HttpRequester, HttpResponse } from '../../lib/utils/httpRequest';

const defaultResponse = (): HttpResponse => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: { get: () => null },
  json: async () => [],
  text: async () => '[]',
});

const answerDefault: HttpRequester = async () => defaultResponse();

export const httpRequestStub = vi.fn<HttpRequester>(answerDefault);

/**
 * Route every runtime request to `impl`, which may answer with a partial
 * response; returns the stub for call assertions.
 */
export const stubHttpRequest = (impl: (...args: never[]) => unknown): typeof httpRequestStub => (
  httpRequestStub.mockImplementation(impl as unknown as HttpRequester)
);

export const resetHttpRequestStub = (): void => {
  httpRequestStub.mockReset();
  httpRequestStub.mockImplementation(answerDefault);
};
