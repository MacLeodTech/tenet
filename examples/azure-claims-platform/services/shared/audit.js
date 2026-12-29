// A stub in place of the audit log.
exports.auditLog = (who, event, what) => console.log(JSON.stringify({who, event, what, at: new Date().toISOString()}));
