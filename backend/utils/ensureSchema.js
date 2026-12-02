const pool = require("../config/db");

/*
| Idempotent schema upgrades applied at startup, so no manual SQL is needed.
|
| employees.device_employee_no — the Employee No. enrolled on the Hikvision
| device / iVMS, for when it differs from employees.id. Optional: when blank,
| the sync falls back to employees.id.
*/
const LOCATION_COLUMNS = {
  clock_in_lat: "DECIMAL(10,7) NULL",
  clock_in_lng: "DECIMAL(10,7) NULL",
  clock_in_accuracy: "DECIMAL(10,1) NULL",
  clock_in_address: "VARCHAR(500) NULL",
  clock_out_lat: "DECIMAL(10,7) NULL",
  clock_out_lng: "DECIMAL(10,7) NULL",
  clock_out_accuracy: "DECIMAL(10,1) NULL",
  clock_out_address: "VARCHAR(500) NULL",
};

async function ensureAttendanceColumns() {
  const [cols] = await pool.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'attendance_logs'`
  );
  if (!cols.length) return;

  const have = new Set(cols.map((c) => c.name));
  const missing = Object.entries(LOCATION_COLUMNS).filter(([name]) => !have.has(name));
  if (missing.length) {
    await pool.query(
      `ALTER TABLE attendance_logs ${missing.map(([n, type]) => `ADD COLUMN ${n} ${type}`).join(", ")}`
    );
    console.log("Schema: added attendance_logs location columns");
  }

  const source = cols.find((c) => c.name === "source");
  if (source && source.type.startsWith("enum(") && !source.type.includes("'Mobile'")) {
    const type = source.type.replace(/\)$/, ",'Mobile')");
    await pool.query(`ALTER TABLE attendance_logs MODIFY source ${type} DEFAULT 'Manual'`);
    console.log("Schema: attendance_logs.source now accepts 'Mobile'");
  }
}

async function ensureEmployeeDeviceNo() {
  const [cols] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'employees'
       AND COLUMN_NAME = 'device_employee_no'`
  );

  if (!cols.length) {
    await pool.query(
      `ALTER TABLE employees
         ADD COLUMN device_employee_no VARCHAR(50) NULL,
         ADD UNIQUE KEY uk_employees_device_no (device_employee_no)`
    );
    console.log("Schema: added employees.device_employee_no");
  }
}

async function ensureMobileAccess() {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS employee_mobile_access (
       employee_id VARCHAR(50) NOT NULL PRIMARY KEY,
       password_hash VARCHAR(100) NOT NULL,
       version INT NOT NULL DEFAULT 1,
       failed_attempts INT NOT NULL DEFAULT 0,
       locked_until DATETIME NULL,
       updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
     )`
  );
}

async function ensureSchema() {
  await ensureMobileAccess();
  await ensureEmployeeDeviceNo();
  await ensureAttendanceColumns();
}

module.exports = ensureSchema;
