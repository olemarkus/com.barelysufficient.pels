import type { HttpResponse } from '../../lib/utils/httpRequest';
import { partialDouble } from './partialDouble';

export const httpResponse = (body: unknown, status = 200): HttpResponse => partialDouble<HttpResponse>({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});
