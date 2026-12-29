// A stub: it shows where each request is signed in and recorded. Never run.
const {requireAuth} = require('../../shared/auth');
const {auditLog} = require('../../shared/audit');

module.exports = app => {
  app.get('/claims/:id', requireAuth(), (request, response) => {
    auditLog(request.user, 'claims.read', request.params.id);
    response.json({id: request.params.id});
  });
};
