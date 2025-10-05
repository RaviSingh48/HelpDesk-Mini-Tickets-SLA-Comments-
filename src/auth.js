function requireRole(allowedRoles) {
  return (req, res, next) => {
    const role = req.header('x-role') || 'user';
    const userId = req.header('x-user-id') || 'anon';
    req.auth = { role, userId };
    if (!allowedRoles.includes(role)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    next();
  };
}

function getAuth(req) {
  return req.auth || { role: 'user', userId: 'anon' };
}

function checkOptimistic(expectedVersion, actualVersion) {
  return Number(expectedVersion) === Number(actualVersion);
}

module.exports = { requireRole, getAuth, checkOptimistic };
