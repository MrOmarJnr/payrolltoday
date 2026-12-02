const { requireAuth } = require("./auth.middleware");
const { authorize } = require("./authorize.middleware");

// Signed-in users only. `read` applies to GET/HEAD and `write` to everything else:
// a list of roles (Administrator always passes), [] for Administrator only,
// or omitted for any signed-in user.
function guard({ read, write } = {}) {
  const canRead = read ? authorize(...read) : null;
  const canWrite = write ? authorize(...write) : null;

  return [
    requireAuth,
    (req, res, next) => {
      const isRead = req.method === "GET" || req.method === "HEAD";
      const check = isRead ? canRead : canWrite;
      return check ? check(req, res, next) : next();
    },
  ];
}

module.exports = { guard };
