// Shared helpers for the API tests. They talk to a RUNNING server, so start it first (npm run dev).
//   npm run test:api
// Environment: API_URL (default http://localhost:5000/api/v1), DEMO_PASSWORD (default Passw0rd!23),
// ADMIN_EMAIL and ADMIN_PASSWORD (read from .env by the npm script).
export const API = process.env.API_URL || 'http://localhost:5000/api/v1';
export const PASSWORD = process.env.DEMO_PASSWORD || 'Passw0rd!23';

export async function call(method, path, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`${API}${path}`, { method, headers, body: payload });
  } catch (err) {
    throw new Error(`Cannot reach ${API}. Is the server running? Start it with npm run dev in another window. (${err.cause?.code || err.message})`);
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* no body */
  }
  return { status: res.status, body: json, data: json && json.data, error: json && json.error };
}

export async function login(email, password = PASSWORD) {
  const r = await call('POST', '/auth/login', { body: { email, password } });
  if (!r.data) throw new Error(`Login failed for ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return { token: r.data.accessToken, user: r.data.user };
}

export async function loginAll() {
  const customer = await login('customer@repairhub.test');
  const tech = await login('phones-tablets-tech1@repairhub.test');
  const other = await login('laptops-computers-tech1@repairhub.test');
  const cats = (await call('GET', '/categories')).data.items;
  const areas = (await call('GET', '/service-areas')).data.items;
  return {
    customer,
    tech,
    other,
    categoryId: cats.find((c) => c.slug === 'phones-tablets').id,
    areaId: areas.find((a) => a.name === 'Ikeja').id,
  };
}

export async function loginAdmin() {
  if (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD) return null;
  try {
    return await login(process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD);
  } catch {
    return null;
  }
}

// request -> quote -> accept. Returns the new job id.
export async function newJob(ctx) {
  const rq = await call('POST', '/requests', {
    token: ctx.customer.token,
    body: {
      categoryId: ctx.categoryId,
      serviceAreaId: ctx.areaId,
      deviceBrand: 'Apple',
      deviceModel: 'iPhone 12',
      description: 'Cracked screen and the battery drains very fast',
      serviceMode: 'DROP_OFF',
    },
  });
  const requestId = rq.data.request.id;
  const q = await call('POST', `/requests/${requestId}/quotes`, {
    token: ctx.tech.token,
    body: {
      diagnosisFee: 5000,
      labour: 15000,
      estimatedHours: 3,
      warrantyDays: 30,
      lines: [{ name: 'Screen', grade: 'ORIGINAL', cost: 20000 }],
    },
  });
  const accept = await call('POST', `/quotes/${q.data.quote.id}/accept`, {
    token: ctx.customer.token,
    body: { scheduledAt: new Date(Date.now() + 86400000).toISOString() },
  });
  return accept.data.job.id;
}

export const setStatus = (ctx, jobId, status) =>
  call('POST', `/jobs/${jobId}/status`, { token: ctx.tech.token, body: { status } });

export async function moveTo(ctx, jobId, target) {
  const path = { DIAGNOSED: ['DIAGNOSED'], REPAIRING: ['DIAGNOSED', 'REPAIRING'], READY: ['DIAGNOSED', 'REPAIRING', 'READY'] }[target] || [];
  for (const s of path) {
    const r = await setStatus(ctx, jobId, s);
    if (r.status !== 200) throw new Error(`Could not move job to ${s}: ${JSON.stringify(r.body)}`);
  }
}

export const jobDetail = async (ctx, jobId, who = 'customer') =>
  (await call('GET', `/jobs/${jobId}`, { token: ctx[who].token })).data.job;
