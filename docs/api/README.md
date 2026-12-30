# API reference

`openapi.json` in this folder is an OpenAPI 3.0.3 document **generated
from the routes themselves** (`src/api/openapi.ts`). It is not written by
hand and a test fails when it and the router differ
(`tests/api/openapi.test.ts`).

What it holds is what the router states, and no more:

- every path and method under `/api/v1` (110 operations on 102 paths at
  the time of writing), routes of routers mounted inside the main one
  included;
- whether a bearer token is needed: everywhere except `GET /health`;
- the roles a route's guard names, in `x-required-roles`. A token with
  the admin role passes every role guard;
- path parameters, and the 401 and 403 answers that follow from the
  above.

What it does not hold: request bodies, query parameters, response
bodies and examples. They are not in the router, so they are not
described, and the document's own description says so. Until they are
added route by route, the route's behaviour is in the documents under
[../enterprise](../enterprise/) and in its tests.

Regenerate after adding or changing a route:

```bash
npm run api:reference
```

`npm run cli -- api-reference` prints it without writing.
