const bcrypt = require("bcryptjs");
const pool = require("../config/db");

const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

const setPassword = async (req, res) => {
  try {
    const password = String(req.body?.password || "");
    if (password.length < 8 || password.length > 72) {
      return res.status(400).json({ success: false, message: "Password must be 8 to 72 characters." });
    }
    const [emp] = await pool.query("SELECT id FROM employees WHERE id = ? LIMIT 1", [req.params.id]);
    if (!emp.length) return res.status(404).json({ success: false, message: "Employee not found." });

    const hash = await bcrypt.hash(password, 12);
    await pool.query(
      `INSERT INTO employee_mobile_access (employee_id, password_hash) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), version = version + 1,
         failed_attempts = 0, locked_until = NULL`,
      [emp[0].id, hash]
    );
    res.json({ success: true, message: "Phone app password saved." });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: "Could not save the password." });
  }
};

async function findEmployee(value, column = "e.id") {
  const [rows] = await pool.query(
    `SELECT e.id, e.first_name, e.last_name, e.email, e.status, d.name AS department,
            m.password_hash, m.version, m.failed_attempts,
            (m.locked_until IS NOT NULL AND m.locked_until > NOW()) AS locked
       FROM employees e
       LEFT JOIN departments d ON d.id = e.department_id
       LEFT JOIN employee_mobile_access m ON m.employee_id = e.id
      WHERE ${column} = ? LIMIT 2`,
    [value]
  );
  return rows.length === 1 ? rows[0] : undefined;
}

const login = async (req, res) => {
  try {
    const id = String(req.body?.employee_id || "").trim();
    const password = String(req.body?.password || "");
    const emp = id && password ? await findEmployee(id, id.includes("@") ? "e.email" : "e.id") : null;
    const wrong = () => res.status(401).json({ success: false, message: "Wrong employee ID, email or password." });

    if (!emp || !emp.password_hash || emp.status !== "Active") return wrong();
    if (emp.locked) {
      return res.status(429).json({ success: false, message: `Too many attempts. Try again in ${LOCK_MINUTES} minutes, or ask HR to reset your password.` });
    }
    if (!(await bcrypt.compare(password, emp.password_hash))) {
      const attempts = emp.failed_attempts + 1;
      await pool.query(
        `UPDATE employee_mobile_access
            SET failed_attempts = ?, locked_until = IF(?, NOW() + INTERVAL ? MINUTE, NULL)
          WHERE employee_id = ?`,
        [attempts >= MAX_ATTEMPTS ? 0 : attempts, attempts >= MAX_ATTEMPTS, LOCK_MINUTES, emp.id]
      );
      return wrong();
    }
    await pool.query(
      "UPDATE employee_mobile_access SET failed_attempts = 0, locked_until = NULL WHERE employee_id = ?",
      [emp.id]
    );
    res.json({
      success: true,
      version: emp.version,
      employee: {
        id: emp.id,
        name: `${emp.first_name} ${emp.last_name}`.trim(),
        email: emp.email || null,
        department: emp.department || null,
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: "Sign-in is unavailable." });
  }
};

const status = async (req, res) => {
  try {
    const emp = await findEmployee(req.params.id);
    res.json({ success: true, active: !!emp && emp.status === "Active" && !!emp.password_hash, version: emp?.version ?? null });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: "Status unavailable." });
  }
};

module.exports = { setPassword, login, status };
