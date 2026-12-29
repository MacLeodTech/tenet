// A stub in place of real token checking.
exports.requireAuth = () => (request, response, next) =>
  request.headers.authorization ? next() : response.status(401).end();
