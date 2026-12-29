// A test function: it reads what the API uploaded, so both ends of the file storage are exercised.
const {app} = require('@azure/functions');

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

app.http('process', {
  methods: ['GET'],
  authLevel: 'anonymous', // only the apps subnet can reach the function at all
  handler: async () => {
    try {
      const reply = await storage('GET', 'uploads/check.txt');
      const text = reply.ok ? await reply.text() : '';
      return {jsonBody: {'worker -> files': text === 'uploaded by the api' ? 'ok' : `refused ${reply.status}`}};
    } catch (error) {
      return {jsonBody: {'worker -> files': `failed: ${error.cause?.code ?? error.message}`}};
    }
  },
});
