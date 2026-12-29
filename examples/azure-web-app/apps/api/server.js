// A test app: GET /check tries each connection the design gives the API, and says how each went.
const http = require('node:http');
const {Client} = require('pg');

/** A storage token for the app's own managed identity; no key or password is involved. */
async function token() {
  const url = `${process.env.IDENTITY_ENDPOINT}?resource=https://storage.azure.com/&api-version=2019-08-01`;
  const reply = await fetch(url, {headers: {'x-identity-header': process.env.IDENTITY_HEADER}});
  if (!reply.ok) throw new Error(`identity ${reply.status}`);
  return (await reply.json()).access_token;
}

const storage = async (method, path, body, extra = {}) => fetch(new URL(path, process.env.FILES_URL), {
  method, body, signal: AbortSignal.timeout(20000),
  headers: {authorization: `Bearer ${await token()}`, 'x-ms-version': '2023-11-03', ...extra},
});

async function database() {
  const db = new Client({
    host: process.env.DATABASE_HOST, database: process.env.DATABASE_NAME, user: process.env.DATABASE_USER,
    password: process.env.DATABASE_PASSWORD, ssl: {rejectUnauthorized: true}, connectionTimeoutMillis: 10000,
    query_timeout: 10000,
  });
  await db.connect();
  try {
    const {rows} = await db.query('select ssl, version from pg_stat_ssl where pid = pg_backend_pid()');
    return rows[0].ssl ? `ok, ${rows[0].version}` : 'connected without TLS';
  } finally {
    await db.end();
  }
}

async function files() {
  const made = await storage('PUT', 'uploads?restype=container');
  if (!made.ok && made.status !== 409) throw new Error(`container ${made.status}`);
  const put = await storage('PUT', 'uploads/check.txt', 'uploaded by the api', {'x-ms-blob-type': 'BlockBlob'});
  return put.ok ? 'ok' : `refused ${put.status}`;
}

const call = async url => {
  const reply = await fetch(url, {signal: AbortSignal.timeout(30000)});
  return reply.ok ? reply : Promise.reject(new Error(`status ${reply.status}`));
};

// Every check gives up on its own, well before the web frontend stops waiting for the lot.
const within = (work, ms = 40000) => Promise.race([work(), new Promise((done, fail) =>
  setTimeout(() => fail(new Error('timed out')), ms).unref())]);
// A timeout's `code` is a number that says nothing, so only a text code is shown.
const reason = error => [error.cause?.code, error.code].find(code => typeof code === 'string') ?? error.name;
const attempt = work => within(work).catch(error => `failed: ${error.message === 'timed out' ? 'timed out' : reason(error)}`);

http.createServer(async (request, response) => {
  if (request.url !== '/check') return response.end('api\n');
  // The worker reads what was stored, so it is called after the upload; the others run beside them.
  const stored = attempt(files);
  const [db, file, worker, notifier] = await Promise.all([
    attempt(database),
    stored,
    stored.then(() => attempt(async () => (await call(`${process.env.WORKER_URL}/api/process`)).json())),
    attempt(async () => (await call(process.env.NOTIFIER_URL), 'ok')),
  ]);
  const result = {'api -> db': db, 'api -> files': file, 'api -> worker': worker, 'api -> notifier': notifier};
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(result));
}).listen(process.env.PORT || 8080);
