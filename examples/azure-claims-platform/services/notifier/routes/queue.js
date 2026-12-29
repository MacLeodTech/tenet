// A stub: the worker reads the queue and takes no requests. Never run.
const {auditLog} = require('../../shared/audit');

module.exports = queue => queue.subscribe(message => auditLog('notifier', 'notification.sent', message.id));
