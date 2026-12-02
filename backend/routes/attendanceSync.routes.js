/*
|--------------------------------------------------------------------------
| Attendance sync — receives clock in/out events from the Aura mobile app
|--------------------------------------------------------------------------
| Authenticated with a shared secret header (x-sync-key = SYNC_API_KEY), NOT a
| user JWT, because the caller is the Aura backend (server-to-server).
|
| It resolves the LEF employee (by email, then by id) and upserts the day's
| row in `attendance_logs` using the existing UNIQUE(employee_id, attendance_date):
|   CLOCK_IN  -> sets clock_in (keeps earliest) + Present/Late status
|   CLOCK_OUT -> sets clock_out + hours_worked
| source is tagged 'Mobile'.
*/
const express = require("express");
const crypto = require("crypto");
const pool = require("../config/db");
const hik = require("../services/hikvision.service");
const mobileAccess = require("../controllers/mobileAccess.controller");

const router = express.Router();

// Format a Hikvision event time ("...T08:14:22+00:00") to MySQL DATETIME,
// matching how hikvision.service stores it.
function toMysqlDateTime(value) {
  if (!value) return null;
  const d = new Date(value);
  if (isNaN(d.getTime())) return null;
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Shared-secret guard
router.use((req, res, next) => {
  const key = req.headers["x-sync-key"];
  if (!process.env.SYNC_API_KEY || key !== process.env.SYNC_API_KEY) {
    return res.status(401).json({ success: false, message: "Invalid or missing sync key." });
  }
  next();
});

router.post("/login", mobileAccess.login);
router.get("/employee-status/:id", mobileAccess.status);

const pad = (n) => String(n).padStart(2, "0");
function parts(ts) {
  const d = ts ? new Date(ts) : new Date();
  if (isNaN(d)) throw new Error("Invalid timestamp");
  // Ghana is UTC+0; use UTC components so date/time match the ISO value.
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
  };
}

async function computeStatus(time) {
  try {
    const [[cs]] = await pool.query("SELECT late_target_time FROM company_settings LIMIT 1");
    if (!cs || !cs.late_target_time) return "Present";
    const [th, tm, tss = 0] = String(cs.late_target_time).split(":").map(Number);
    const threshold = th * 3600 + tm * 60 + Number(tss);
    const [ch, cm, css = 0] = time.split(":").map(Number);
    return (ch * 3600 + cm * 60 + Number(css)) > threshold ? "Late" : "Present";
  } catch { return "Present"; }
}

function readLocation(loc) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const lat = num(loc?.latitude);
  const lng = num(loc?.longitude);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return [null, null, null, null];
  }
  const accuracy = num(loc.accuracy);
  const address = typeof loc.address === "string" ? loc.address.slice(0, 500) : null;
  return [lat, lng, accuracy !== null && accuracy >= 0 && accuracy < 1e8 ? accuracy : null, address];
}

router.post("/clock", async (req, res) => {
  try {
    const { email, employee_id, type, timestamp, location } = req.body || {};
    const kind = String(type || "").toUpperCase();
    if (kind !== "CLOCK_IN" && kind !== "CLOCK_OUT") {
      return res.status(400).json({ success: false, message: "type must be CLOCK_IN or CLOCK_OUT." });
    }

    // Resolve employee: by id first, then by email
    let empId = null;
    if (employee_id) {
      const [r] = await pool.query("SELECT id FROM employees WHERE id = ? LIMIT 1", [employee_id]);
      if (r.length) empId = r[0].id;
    }
    if (!empId && email) {
      const [r] = await pool.query("SELECT id FROM employees WHERE email = ? LIMIT 1", [email]);
      if (r.length) empId = r[0].id;
    }
    if (!empId) {
      return res.status(404).json({ success: false, message: `No LEF employee found for ${email || employee_id}.` });
    }

    const { date, time } = parts(timestamp);
    const gps = readLocation(location);

    // MySQL assigns left to right: set each column before the one that compares against it.
    if (kind === "CLOCK_IN") {
      const status = await computeStatus(time);
      const earliest = "clock_in IS NULL OR VALUES(clock_in) <= clock_in";
      await pool.query(
        `INSERT INTO attendance_logs
           (id, employee_id, attendance_date, clock_in, status, source, is_manual,
            clock_in_lat, clock_in_lng, clock_in_accuracy, clock_in_address)
         VALUES (?, ?, ?, ?, ?, 'Mobile', 0, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           clock_in_lat      = IF(${earliest}, VALUES(clock_in_lat), clock_in_lat),
           clock_in_lng      = IF(${earliest}, VALUES(clock_in_lng), clock_in_lng),
           clock_in_accuracy = IF(${earliest}, VALUES(clock_in_accuracy), clock_in_accuracy),
           clock_in_address  = IF(${earliest}, VALUES(clock_in_address), clock_in_address),
           status            = IF(${earliest}, VALUES(status), status),
           clock_in          = IF(${earliest}, VALUES(clock_in), clock_in),
           hours_worked      = IF(clock_out IS NOT NULL,
                                  ROUND(TIME_TO_SEC(TIMEDIFF(clock_out, clock_in)) / 3600, 2),
                                  hours_worked),
           source            = 'Mobile'`,
        [crypto.randomUUID(), empId, date, time, status, ...gps]
      );
      return res.json({ success: true, message: "Clock-in synced.", employee_id: empId, date, time, status });
    }

    // CLOCK_OUT
    const latest = "clock_out IS NULL OR VALUES(clock_out) >= clock_out";
    await pool.query(
      `INSERT INTO attendance_logs
         (id, employee_id, attendance_date, clock_out, source, is_manual,
          clock_out_lat, clock_out_lng, clock_out_accuracy, clock_out_address)
       VALUES (?, ?, ?, ?, 'Mobile', 0, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         clock_out_lat      = IF(${latest}, VALUES(clock_out_lat), clock_out_lat),
         clock_out_lng      = IF(${latest}, VALUES(clock_out_lng), clock_out_lng),
         clock_out_accuracy = IF(${latest}, VALUES(clock_out_accuracy), clock_out_accuracy),
         clock_out_address  = IF(${latest}, VALUES(clock_out_address), clock_out_address),
         clock_out          = IF(${latest}, VALUES(clock_out), clock_out),
         hours_worked       = IF(clock_in IS NOT NULL,
                                 ROUND(TIME_TO_SEC(TIMEDIFF(clock_out, clock_in)) / 3600, 2),
                                 hours_worked),
         source             = 'Mobile'`,
      [crypto.randomUUID(), empId, date, time, ...gps]
    );
    return res.json({ success: true, message: "Clock-out synced.", employee_id: empId, date, time });
  } catch (e) {
    console.error("[attendance-sync]", e);
    return res.status(500).json({ success: false, message: e.message });
  }
});

/*
| Hikvision ingest — the on-prem agent POSTs the raw AcsEvent InfoList here.
| We stage them in hikvision_raw_logs (same shape as the device pull) then run
| the EXISTING processRawLogs() + processAttendance() so cloud behaviour is
| identical to the old on-prem cron. Idempotent: serial_no is unique.
*/
router.post("/hikvision", async (req, res) => {
  try {
    const events = Array.isArray(req.body?.events) ? req.body.events : [];
    if (!events.length) return res.json({ success: true, message: "No events.", inserted: 0 });

    let inserted = 0, skipped = 0;
    for (const event of events) {
      const employeeNo = String(event.employeeNoString || "").trim();
      if (!employeeNo || employeeNo === "0001") { skipped++; continue; }
      const eventTime = toMysqlDateTime(event.time);
      if (!eventTime) { skipped++; continue; }

      // Stage all events; ones whose device employee no has no LEF employee yet
      // stay pending in processRawLogs() until that employee is created.
      const [r] = await pool.query(
        `INSERT IGNORE INTO hikvision_raw_logs
           (serial_no, employee_id, employee_name, event_type, event_time, source, raw_json)
         VALUES (?,?,?,?,?,?,?)`,
        [Number(event.serialNo || 0), employeeNo, String(event.name || "").trim(),
         String(event.currentVerifyMode || ""), eventTime, "hikvision", JSON.stringify(event)]
      );
      if (r.affectedRows) inserted++; else skipped++;
    }

    // Run the same pipeline the cron used
    const raw = await hik.processRawLogs();
    const att = await hik.processAttendance();

    return res.json({
      success: true,
      message: "Hikvision events ingested.",
      received: events.length, inserted, skipped,
      processed: { biometricImported: raw.imported, attendanceUpdated: raw.attendanceUpdated, attendanceProcessed: att.processed },
    });
  } catch (e) {
    console.error("[attendance-sync/hikvision]", e);
    return res.status(500).json({ success: false, message: e.message });
  }
});

module.exports = router;
