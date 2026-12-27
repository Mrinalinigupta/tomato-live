const json = (schema) => ({ content: { 'application/json': { schema } } });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const str = { type: 'string' };
const num = { type: 'number' };
const int = { type: 'integer' };
const obj = (properties, required) => ({ type: 'object', properties, ...(required && { required }) });
const param = (name) => ({ name, in: 'path', required: true, schema: str });

const op = (tag, summary, { params = [], body, ok = 200, response, open, errors = [400, 401, 403, 404, 409] } = {}) => ({
  tags: [tag], summary, parameters: params,
  ...(open && { security: [] }),
  ...(body && { requestBody: { required: true, ...json(body) } }),
  responses: {
    [ok]: { description: 'Success', ...(response && json(response)) },
    ...Object.fromEntries(errors.map((c) => [c, { description: 'Error', ...json(ref('Error')) }])),
  },
});
const id = param('id');

export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live', version: '1.0.0',
    description: 'Order dispatch and live tracking. Status flow: PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, or CANCELLED before pickup.',
  },
  servers: [{ url: '/' }],
  security: [{ bearer: [] }],
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: obj({ error: obj({ code: str, message: str, details: {} }, ['code', 'message']) }, ['error']),
      LatLng: obj({ lat: num, lng: num }, ['lat', 'lng']),
      Order: obj({
        id: str, status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
        total: num, payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'REFUND_DUE'] },
        customer_id: str, restaurant_id: str, rider_id: { ...str, nullable: true },
        items: { type: 'array', items: obj({ name: str, qty: int, price: num }) },
        pickup: ref('LatLng'), drop: ref('LatLng'), eta_seconds: { ...int, nullable: true }, promised_at: str,
      }),
      CreateOrder: {
        ...obj({
          restaurant_id: str,
          items: { type: 'array', minItems: 1, items: obj({ name: str, qty: { ...int, minimum: 1 }, price: num }, ['name', 'qty']) },
          drop: { ...ref('LatLng') },
        }, ['restaurant_id', 'items']),
        example: { restaurant_id: 'RESTAURANT_ID', items: [{ name: 'Paneer Biryani', qty: 2, price: 249 }], drop: { lat: 12.975, lng: 77.6 } },
      },
      TrackingEvent: obj({
        type: { type: 'string', enum: ['snapshot', 'status', 'rider_assigned', 'location'] }, order_id: str, status: str,
        rider: obj({ id: str, lat: num, lng: num, updated_at: str }), eta_seconds: int, eta_minutes: int, at: str,
      }),
    },
  },
  paths: {
    '/api/auth/register': { post: op('Auth', 'Register a customer, restaurant or rider', { open: true, ok: 201, body: obj({ email: str, password: str, name: str, role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, location: ref('LatLng'), capacity: int }, ['email', 'password', 'name', 'role']) }) },
    '/api/auth/login': { post: op('Auth', 'Log in and get a JWT', { open: true, body: obj({ email: str, password: str }, ['email', 'password']) }) },
    '/api/orders': {
      post: op('Orders', 'Create an order (customer)', { ok: 201, response: ref('Order'), body: ref('CreateOrder'), params: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: str }] }),
      get: op('Orders', 'List my recent orders'),
    },
    '/api/orders/{id}': { get: op('Orders', 'Get an order', { params: [id], response: ref('Order') }) },
    '/api/orders/{id}/status': { post: op('Orders', 'Move an order to its next status', { params: [id], response: ref('Order'), body: obj({ status: str, reason: str }, ['status']) }) },
    '/api/orders/{id}/track': {
      get: {
        ...op('Tracking', 'Live tracking stream (Server-Sent Events). EventSource clients may pass ?token=', { params: [id, { name: 'token', in: 'query', schema: str }] }),
        responses: { 200: { description: 'Each "data:" line is one TrackingEvent', content: { 'text/event-stream': { schema: ref('TrackingEvent') } } } },
      },
    },
    '/api/riders/{id}': { get: op('Riders', 'Rider state: online, location, active orders', { params: [id] }) },
    '/api/riders/{id}/location': { post: op('Riders', 'Send a location ping (every 5 seconds)', { params: [id], body: ref('LatLng') }) },
    '/api/riders/{id}/offers': { get: op('Riders', 'Open offers for this rider', { params: [id], response: obj({ offers: { type: 'array', items: obj({ offer_id: str, order_id: str, distance_m: int, batched: { type: 'boolean' }, expires_at: str }) } }) }) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: op('Riders', 'Accept an offer within 30 seconds', { params: [id, param('offerId')] }) },
    '/api/riders/{id}/offers/{offerId}/decline': { post: op('Riders', 'Decline an offer', { params: [id, param('offerId')] }) },
    '/api/payments/webhook': { post: op('Payments', 'Signed payment event', { open: true, params: [{ name: 'X-Signature', in: 'header', required: true, schema: str, description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>' }], body: obj({ id: str, type: { type: 'string', enum: ['payment.succeeded'] }, data: obj({ order_id: str, amount: num }) }, ['id', 'type', 'data']), errors: [400, 401, 404, 422] }) },
    '/api/support/ask': { post: op('Support', 'Ask about an order; defaults to your latest one', { body: obj({ question: str, order_id: str }, ['question']) }) },
    '/api/ops/delays': { get: op('Ops', 'Delay reasons across recent orders (admin)') },
    '/api/ops/orders/{id}/delay': { get: op('Ops', 'Delay reason for one order (admin)', { params: [id] }) },
    '/api/ops/surge': { get: op('Ops', 'Current surge level (admin)') },
    '/api/eval/actors': { post: op('Eval', 'Create test actors (only when EVAL_HOOKS_ENABLED=true)', { open: true, ok: 201, body: obj({ riders: int, restaurants: int, customers: int, near: ref('LatLng'), rider_capacity: int }) }) },
  },
};

export const docsPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Tomato Live API</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div><script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: '/openapi.json', dom_id: '#ui', persistAuthorization: true });</script></body></html>`;
