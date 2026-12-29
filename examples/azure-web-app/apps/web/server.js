// A test app: it only shows that the web frontend can reach the API.
const http = require('node:http');

http.createServer(async (request, response) => {
  if (request.url !== '/check') return response.end('shop\n');
  let result;
  try {
    const reply = await fetch(`${process.env.API_URL}/check`, {signal: AbortSignal.timeout(100000)});
    result = {'web -> api': reply.status, ...(reply.ok ? await reply.json() : {})};
  } catch (error) {
    result = {'web -> api': typeof error.cause?.code === 'string' ? error.cause.code : error.name};
  }
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(result));
}).listen(process.env.PORT || 8080);
