// Turns snake_case keys into camelCase in the data of every JSON response from the routes it is mounted on.
// Used on /requests and /quotes, which return database rows, so the whole API answers in camelCase.
const camelKey = (k) => k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

const camel = (v) => {
  if (Array.isArray(v)) return v.map(camel);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [camelKey(k), camel(x)]));
  }
  return v;
};

export default function camelizeResponses(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => json(body && body.success === true ? { ...body, data: camel(body.data) } : body);
  next();
}
