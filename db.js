const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');

// Return DATE columns as plain 'YYYY-MM-DD' strings (not JS Date objects)
types.setTypeParser(1082, (v) => v);

// Connection settings come from the .env file (see .env.example).
// Either set DATABASE_URL, or set DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME.
const pool = new Pool(
  process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT) || 5432,
        user: process.env.DB_USER || 'postgres',
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME || 'hospital'
      }
);

// =====================================================================
// Row -> object converters (same shapes the rest of the app already uses)
// =====================================================================
function rowToUser(r) {
  if (!r) return undefined;
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    passwordHash: r.password_hash,
    salt: r.salt,
    role: r.role,
    specialty: r.specialty || undefined,
    phone: r.phone || '',
    hospitalId: r.hospital_id || null,
    hospitalName: r.hospital_name || null,
    qualifications: r.qualifications || undefined,
    experienceYears: r.experience_years == null ? null : r.experience_years,
    status: r.status || 'active',
    createdAt: r.created_at
  };
}

function rowToAppt(r) {
  if (!r) return undefined;
  return {
    id: r.id,
    patientId: r.patient_id,
    patientName: r.patient_name,
    phone: r.phone || '',
    doctorId: r.doctor_id,
    doctorName: r.doctor_name,
    specialty: r.specialty,
    date: r.date,
    time: r.time,
    reason: r.reason || '',
    type: r.type,
    token: r.token,
    checklist: r.checklist || [],
    status: r.status,
    hospitalId: r.hospital_id || null,
    hospitalName: r.hospital_name || null,
    endTime: r.end_time || null,
    patientAge: r.patient_age == null ? null : r.patient_age,
    patientGender: r.patient_gender || null,
    patientAddress: r.patient_address || '',
    amountPaid: r.amount_paid || 0,
    paymentMethod: r.payment_method || null,
    paymentRef: r.payment_ref || null,
    createdAt: r.created_at
  };
}

// =====================================================================
// Setup: create tables, import old JSON data once
// =====================================================================
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hospitals (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      city       TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS hospitals_name_city_idx ON hospitals (LOWER(name), LOWER(city))');

  // ---- One table per kind of account: patients, doctors, admins ----
  await pool.query(`
    CREATE TABLE IF NOT EXISTS patients (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      email         TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      salt          TEXT NOT NULL,
      phone         TEXT NOT NULL DEFAULT '',
      status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS patients_email_lower_idx ON patients (LOWER(email))');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS doctors (
      id                TEXT PRIMARY KEY,
      name              TEXT NOT NULL,
      email             TEXT NOT NULL,
      password_hash     TEXT,
      salt              TEXT,
      phone             TEXT NOT NULL DEFAULT '',
      specialty         TEXT NOT NULL DEFAULT '',
      qualifications    TEXT,
      experience_years  INTEGER,
      hospital_id       TEXT REFERENCES hospitals(id),
      status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('invited', 'active', 'suspended')),
      invite_token_hash TEXT,
      invite_expires_at TIMESTAMPTZ,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS doctors_email_lower_idx ON doctors (LOWER(email))');
  await pool.query('CREATE INDEX IF NOT EXISTS doctors_hospital_idx ON doctors (hospital_id)');
  await pool.query('CREATE INDEX IF NOT EXISTS doctors_invite_hash_idx ON doctors (invite_token_hash)');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS admins (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      email         TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      salt          TEXT NOT NULL,
      phone         TEXT NOT NULL DEFAULT '',
      status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS admins_email_lower_idx ON admins (LOWER(email))');

  // Databases from earlier versions have a single "users" table: copy it into the three tables above
  await migrateLegacyUsers();

  // (the tables below point at doctors / patients through foreign keys added by ensureForeignKeys)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS appointments (
      id           TEXT PRIMARY KEY,
      patient_id   TEXT NOT NULL,
      patient_name TEXT NOT NULL,
      phone        TEXT DEFAULT '',
      doctor_id    TEXT NOT NULL,
      doctor_name  TEXT NOT NULL,
      specialty    TEXT,
      date         DATE NOT NULL,
      time         TEXT NOT NULL,
      reason       TEXT DEFAULT '',
      type         TEXT NOT NULL DEFAULT 'normal' CHECK (type IN ('normal', 'emergency')),
      token        INTEGER NOT NULL DEFAULT 0,
      checklist    JSONB NOT NULL DEFAULT '[]',
      status       TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'rejected', 'cancelled')),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  // Columns added in later versions (ALTER so older databases get them too)
  await pool.query(`
    ALTER TABLE appointments
      ADD COLUMN IF NOT EXISTS amount_paid     INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS payment_method  TEXT,
      ADD COLUMN IF NOT EXISTS payment_ref     TEXT,
      ADD COLUMN IF NOT EXISTS hospital_id     TEXT REFERENCES hospitals(id),
      ADD COLUMN IF NOT EXISTS hospital_name   TEXT,
      ADD COLUMN IF NOT EXISTS end_time        TEXT,
      ADD COLUMN IF NOT EXISTS patient_age     INTEGER,
      ADD COLUMN IF NOT EXISTS patient_gender  TEXT,
      ADD COLUMN IF NOT EXISTS patient_address TEXT
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS appointments_doctor_date_idx ON appointments (doctor_id, date)');
  await pool.query('CREATE INDEX IF NOT EXISTS appointments_patient_idx ON appointments (patient_id)');
  // Appointments are booked for a time window (session), so several patients can share the same
  // start time. Remove the old "one patient per start time" rule if an earlier version created it.
  await pool.query('DROP INDEX IF EXISTS appointments_no_double_booking_idx');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS doctor_schedules (
      doctor_id         TEXT PRIMARY KEY,
      work_start        TEXT NOT NULL DEFAULT '09:00',
      work_end          TEXT NOT NULL DEFAULT '17:00',
      lunch_start       TEXT NOT NULL DEFAULT '13:00',
      lunch_end         TEXT NOT NULL DEFAULT '14:00',
      slots_per_day     INTEGER NOT NULL DEFAULT 20,
      emergency_percent INTEGER NOT NULL DEFAULT 20
    )
  `);
  // Weekly recurring days off, stored as weekday numbers (0 = Sunday ... 6 = Saturday)
  await pool.query(
    "ALTER TABLE doctor_schedules ADD COLUMN IF NOT EXISTS weekly_off_days INTEGER[] NOT NULL DEFAULT '{}'"
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS doctor_leave (
      doctor_id TEXT NOT NULL,
      date      DATE NOT NULL,
      PRIMARY KEY (doctor_id, date)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS doctor_blocks (
      id         TEXT PRIMARY KEY,
      doctor_id  TEXT NOT NULL,
      date       DATE NOT NULL,
      start_time TEXT NOT NULL,
      end_time   TEXT NOT NULL
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS doctor_blocks_doctor_idx ON doctor_blocks (doctor_id, date)');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS queue (
      doctor_id   TEXT NOT NULL,
      date        DATE NOT NULL,
      now_serving INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (doctor_id, date)
    )
  `);

  await ensureForeignKeys();
  await importOldJsonData();
  await setupHospitals();
}

// ---------------------------------------------------------------------
// One-time migration: old single "users" table  ->  patients / doctors / admins
// Runs in one transaction (all or nothing). The old table is NOT deleted: it is renamed to
// "users_legacy" so you can check everything and drop it yourself later.
// ---------------------------------------------------------------------
async function migrateLegacyUsers() {
  const exists = await pool.query("SELECT to_regclass('users') AS t");
  if (!exists.rows[0].t) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM users');
    const counts = { patient: 0, doctor: 0, admin: 0 };
    for (const r of rows) {
      if (!(r.role in counts)) continue;
      await insertAccountRow(client, {
        id: r.id, name: r.name, email: r.email, passwordHash: r.password_hash, salt: r.salt, role: r.role,
        phone: r.phone, specialty: r.specialty, qualifications: r.qualifications, experienceYears: r.experience_years,
        hospitalId: r.hospital_id, status: r.status, inviteTokenHash: r.invite_token_hash,
        inviteExpiresAt: r.invite_expires_at, createdAt: r.created_at
      }, 'ON CONFLICT DO NOTHING');
      counts[r.role]++;
    }

    // other tables used to point at users(id): detach them so users can be renamed
    const fks = await client.query(`
      SELECT c.conrelid::regclass::text AS tbl, c.conname
      FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass AND c.conrelid <> 'users'::regclass
    `);
    for (const fk of fks.rows) {
      await client.query(`ALTER TABLE ${fk.tbl} DROP CONSTRAINT "${fk.conname.replace(/"/g, '""')}"`);
    }
    await client.query('ALTER TABLE users RENAME TO users_legacy');
    await client.query('COMMIT');
    console.log(`Moved accounts from "users" into separate tables: ${counts.patient} patient(s), ${counts.doctor} doctor(s), ${counts.admin} admin(s).`);
    console.log('The old table was kept as "users_legacy" - you can drop it once you have checked everything.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Link the other tables to the right account table (adds each link only if it is missing)
async function ensureForeignKeys() {
  const links = [
    ['appointments',     'fk_appointments_patient', 'patient_id', 'patients'],
    ['appointments',     'fk_appointments_doctor',  'doctor_id',  'doctors'],
    ['doctor_schedules', 'fk_schedules_doctor',     'doctor_id',  'doctors'],
    ['doctor_leave',     'fk_leave_doctor',         'doctor_id',  'doctors'],
    ['doctor_blocks',    'fk_blocks_doctor',        'doctor_id',  'doctors'],
    ['queue',            'fk_queue_doctor',         'doctor_id',  'doctors']
  ];
  for (const [table, name, column, ref] of links) {
    const found = await pool.query('SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass', [name, table]);
    if (!found.rows.length) {
      await pool.query(`ALTER TABLE ${table} ADD CONSTRAINT ${name} FOREIGN KEY (${column}) REFERENCES ${ref}(id)`);
    }
  }
}

// First run: add a few starter hospitals. Every doctor / appointment that has no hospital yet
// (accounts created before multi-hospital support) is attached to "City Hospital".
async function setupHospitals() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM hospitals');
  if (rows[0].n === 0) {
    const starters = [
      ['city-hospital', 'City Hospital'],
      ['green-valley-medical-center', 'Green Valley Medical Center'],
      ['sunrise-multispeciality-hospital', 'Sunrise Multispeciality Hospital']
    ];
    for (const [id, name] of starters) {
      await pool.query('INSERT INTO hospitals (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, name]);
    }
    console.log('Added starter hospitals (you can add more from the doctor sign-up page).');
  }

  await pool.query(`
    UPDATE doctors SET hospital_id = COALESCE(
      (SELECT id FROM hospitals WHERE id = 'city-hospital'),
      (SELECT id FROM hospitals ORDER BY created_at, id LIMIT 1))
    WHERE hospital_id IS NULL
  `);
  await pool.query(`
    UPDATE appointments a SET hospital_id = d.hospital_id, hospital_name = h.name
    FROM doctors d JOIN hospitals h ON h.id = d.hospital_id
    WHERE a.doctor_id = d.id AND a.hospital_id IS NULL
  `);
}

function readOldJson(name) {
  const file = path.join(__dirname, name);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf-8').trim();
  return raw ? JSON.parse(raw) : [];
}

async function tableIsEmpty(table) {
  const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`);
  return rows[0].n === 0;
}

// One-time import: for each empty table, copy over the old JSON file if it exists.
// Rows that don't fit (e.g. very old data pointing at accounts that no longer exist) are skipped.
async function importOldJsonData() {
  // ---- accounts (must go first: other tables point at them) ----
  const noAccounts = (await tableIsEmpty('patients')) && (await tableIsEmpty('doctors')) && (await tableIsEmpty('admins'));
  if (noAccounts) {
    const old = readOldJson('users.json');
    for (const u of old) {
      try {
        await insertAccountRow(pool, u, 'ON CONFLICT DO NOTHING');
      } catch (e) { /* skip rows that don't fit */ }
    }
    if (old.length) console.log(`Imported ${old.length} account(s) from users.json.`);
  }

  // ---- appointments ----
  if (await tableIsEmpty('appointments')) {
    const old = readOldJson('appointments.json');
    let ok = 0, skipped = 0;
    for (const a of old) {
      try {
        await pool.query(
          `INSERT INTO appointments
             (id, patient_id, patient_name, phone, doctor_id, doctor_name, specialty, date, time,
              reason, type, token, checklist, status, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            String(a.id), a.patientId, a.patientName, a.phone || '', String(a.doctorId), a.doctorName,
            a.specialty || null, a.date, a.time, a.reason || '',
            a.type === 'emergency' ? 'emergency' : 'normal',
            Number(a.token) || 0, JSON.stringify(a.checklist || []),
            ['confirmed', 'rejected', 'cancelled'].includes(a.status) ? a.status : 'confirmed',
            a.createdAt || new Date().toISOString()
          ]
        );
        ok++;
      } catch (e) { skipped++; }
    }
    if (old.length) console.log(`Imported ${ok} appointment(s) from appointments.json` + (skipped ? ` (${skipped} skipped - old data that didn't fit)` : '') + '.');
  }

  // ---- doctor schedules, leave days, blocked ranges ----
  if (await tableIsEmpty('doctor_schedules')) {
    const old = readOldJson('schedules.json');
    for (const s of old) {
      try {
        await pool.query(
          `INSERT INTO doctor_schedules (doctor_id, work_start, work_end, lunch_start, lunch_end, slots_per_day, emergency_percent)
           VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
          [s.doctorId, s.workStart || '09:00', s.workEnd || '17:00', s.lunchStart || '13:00', s.lunchEnd || '14:00',
           Number(s.slotsPerDay) || 20, s.emergencyPercent !== undefined ? Number(s.emergencyPercent) : 20]
        );
        for (const d of s.leaveDates || []) {
          await pool.query('INSERT INTO doctor_leave (doctor_id, date) VALUES ($1,$2) ON CONFLICT DO NOTHING', [s.doctorId, d]);
        }
        for (const b of s.blockedSlots || []) {
          await pool.query(
            'INSERT INTO doctor_blocks (id, doctor_id, date, start_time, end_time) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
            [String(b.id), s.doctorId, b.date, b.start, b.end]
          );
        }
      } catch (e) { /* skip schedules for accounts that no longer exist */ }
    }
    if (old.length) console.log('Imported doctor schedules from schedules.json.');
  }

  // ---- queue ----
  if (await tableIsEmpty('queue')) {
    const old = readOldJson('queue.json');
    for (const q of old) {
      try {
        await pool.query(
          'INSERT INTO queue (doctor_id, date, now_serving) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [q.doctorId, q.date, Number(q.nowServing) || 0]
        );
      } catch (e) { /* skip */ }
    }
    if (old.length) console.log('Imported queue state from queue.json.');
  }
}

// =====================================================================
// Accounts: patients, doctors and admins (one table each)
// =====================================================================
// Insert one account into the table that matches its role.
// `q` is the pool or a transaction client. `onConflict` can be 'ON CONFLICT DO NOTHING'.
async function insertAccountRow(q, u, onConflict = '') {
  const created = u.createdAt || new Date().toISOString();
  if (u.role === 'patient') {
    await q.query(
      `INSERT INTO patients (id, name, email, password_hash, salt, phone, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ${onConflict}`,
      [u.id, u.name, u.email, u.passwordHash, u.salt, u.phone || '', u.status === 'suspended' ? 'suspended' : 'active', created]
    );
  } else if (u.role === 'doctor') {
    await q.query(
      `INSERT INTO doctors (id, name, email, password_hash, salt, phone, specialty, qualifications, experience_years,
                            hospital_id, status, invite_token_hash, invite_expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ${onConflict}`,
      [u.id, u.name, u.email, u.passwordHash || null, u.salt || null, u.phone || '', u.specialty || '',
       u.qualifications || null, Number.isInteger(u.experienceYears) ? u.experienceYears : null,
       u.hospitalId || null, ['invited', 'active', 'suspended'].includes(u.status) ? u.status : 'active',
       u.inviteTokenHash || null, u.inviteExpiresAt || null, created]
    );
  } else if (u.role === 'admin') {
    await q.query(
      `INSERT INTO admins (id, name, email, password_hash, salt, phone, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ${onConflict}`,
      [u.id, u.name, u.email, u.passwordHash, u.salt, u.phone || '', u.status === 'suspended' ? 'suspended' : 'active', created]
    );
  } else {
    throw new Error(`Unknown account type: ${u.role}`);
  }
}

// One query that searches the patients, doctors and admins tables and returns rows in the same shape
function accountsQuery(patientWhere, doctorWhere, adminWhere) {
  return `
    SELECT 'patient' AS role, p.id, p.name, p.email, p.password_hash, p.salt, p.phone, p.status, p.created_at,
           NULL::text AS specialty, NULL::text AS qualifications, NULL::int AS experience_years,
           NULL::text AS hospital_id, NULL::text AS hospital_name
      FROM patients p WHERE ${patientWhere}
    UNION ALL
    SELECT 'doctor', d.id, d.name, d.email, d.password_hash, d.salt, d.phone, d.status, d.created_at,
           d.specialty, d.qualifications, d.experience_years, d.hospital_id, h.name
      FROM doctors d LEFT JOIN hospitals h ON h.id = d.hospital_id WHERE ${doctorWhere}
    UNION ALL
    SELECT 'admin', a.id, a.name, a.email, a.password_hash, a.salt, a.phone, a.status, a.created_at,
           NULL, NULL, NULL, NULL, NULL
      FROM admins a WHERE ${adminWhere}`;
}

const DOCTOR_SELECT = `
  SELECT 'doctor' AS role, d.id, d.name, d.email, d.password_hash, d.salt, d.phone, d.status, d.created_at,
         d.specialty, d.qualifications, d.experience_years, d.hospital_id, h.name AS hospital_name
  FROM doctors d LEFT JOIN hospitals h ON h.id = d.hospital_id`;

// Any account (patient, doctor or admin) by id / by email
async function findUserById(id) {
  const { rows } = await pool.query(accountsQuery('p.id = $1', 'd.id = $1', 'a.id = $1'), [id]);
  return rowToUser(rows[0]);
}
async function findUserByEmail(email) {
  const { rows } = await pool.query(
    accountsQuery('LOWER(p.email) = LOWER($1)', 'LOWER(d.email) = LOWER($1)', 'LOWER(a.email) = LOWER($1)'),
    [email]
  );
  return rowToUser(rows[0]);
}

async function findDoctorById(id) {
  const { rows } = await pool.query(`${DOCTOR_SELECT} WHERE d.id = $1`, [id]);
  return rowToUser(rows[0]);
}
// Active doctors, or only the active doctors of one hospital
async function listDoctors(hospitalId) {
  const { rows } = hospitalId
    ? await pool.query(`${DOCTOR_SELECT} WHERE d.status = 'active' AND d.hospital_id = $1 ORDER BY d.name`, [hospitalId])
    : await pool.query(`${DOCTOR_SELECT} WHERE d.status = 'active' ORDER BY d.name`);
  return rows.map(rowToUser);
}
// Every doctor, whatever their status (invited / active / suspended) - for the admin
async function listAllDoctors() {
  const { rows } = await pool.query(`${DOCTOR_SELECT} ORDER BY d.name`);
  return rows.map(rowToUser);
}

// Create a patient, doctor or admin. The email must be unused in ALL three tables;
// a clash throws an error with code '23505' (same as a database unique violation).
async function createUser(u) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['email:' + String(u.email).toLowerCase()]);
    const dup = await client.query(
      `SELECT 1 FROM patients WHERE LOWER(email) = LOWER($1)
       UNION ALL SELECT 1 FROM doctors WHERE LOWER(email) = LOWER($1)
       UNION ALL SELECT 1 FROM admins WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [u.email]
    );
    if (dup.rows.length) {
      const err = new Error('An account with that email already exists.');
      err.code = '23505';
      throw err;
    }
    await insertAccountRow(client, u);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---- Doctor invitations ----
async function findUserByInviteHash(hash) {
  const { rows } = await pool.query(
    `${DOCTOR_SELECT} WHERE d.invite_token_hash = $1 AND d.status = 'invited' AND d.invite_expires_at > now()`,
    [hash]
  );
  return rowToUser(rows[0]);
}
async function setInviteToken(userId, hash, expiresAt) {
  const { rowCount } = await pool.query(
    "UPDATE doctors SET invite_token_hash = $2, invite_expires_at = $3 WHERE id = $1 AND status = 'invited'",
    [userId, hash, expiresAt]
  );
  return rowCount > 0;
}
// The doctor sets a password: the account becomes active and the invitation can't be used again
async function activateInvitedUser(userId, passwordHash, salt) {
  const { rowCount } = await pool.query(
    `UPDATE doctors SET password_hash = $2, salt = $3, status = 'active', invite_token_hash = NULL, invite_expires_at = NULL
     WHERE id = $1 AND status = 'invited'`,
    [userId, passwordHash, salt]
  );
  return rowCount > 0;
}
// Withdraw an invitation that was never accepted (removes the unused doctor profile)
async function deleteInvitedDoctor(id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query("SELECT id FROM doctors WHERE id = $1 AND status = 'invited' FOR UPDATE", [id]);
    if (!rows.length) { await client.query('ROLLBACK'); return false; }
    for (const t of ['doctor_leave', 'doctor_blocks', 'doctor_schedules', 'queue']) {
      await client.query(`DELETE FROM ${t} WHERE doctor_id = $1`, [id]);
    }
    await client.query('DELETE FROM doctors WHERE id = $1', [id]);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
// Suspend / reactivate a patient or doctor account (admin accounts can't be changed this way)
async function setUserStatus(id, status) {
  for (const table of ['patients', 'doctors']) {
    const { rowCount } = await pool.query(
      `UPDATE ${table} SET status = $2 WHERE id = $1 AND status IN ('active', 'suspended')`,
      [id, status]
    );
    if (rowCount > 0) return true;
  }
  return false;
}
async function setDoctorExperience(id, years) {
  const { rowCount } = await pool.query('UPDATE doctors SET experience_years = $2 WHERE id = $1', [id, years]);
  return rowCount > 0;
}
async function hasAdmin() {
  const { rows } = await pool.query('SELECT 1 FROM admins LIMIT 1');
  return rows.length > 0;
}
async function listPatients() {
  const { rows } = await pool.query(`
    SELECT p.id, p.name, p.email, p.phone, p.status, p.created_at,
           (SELECT COUNT(*)::int FROM appointments a WHERE a.patient_id = p.id) AS appointment_count
    FROM patients p ORDER BY p.name
  `);
  return rows.map(r => ({
    id: r.id, name: r.name, email: r.email, phone: r.phone || '', status: r.status,
    appointmentCount: r.appointment_count, createdAt: r.created_at
  }));
}

// =====================================================================
// Hospitals
// =====================================================================
async function listHospitals() {
  const { rows } = await pool.query(`
    SELECT h.id, h.name, h.city,
           (SELECT COUNT(*)::int FROM doctors d WHERE d.hospital_id = h.id AND d.status = 'active') AS doctor_count
    FROM hospitals h ORDER BY h.name
  `);
  return rows.map(r => ({ id: r.id, name: r.name, city: r.city, doctorCount: r.doctor_count }));
}
async function findHospital(id) {
  const { rows } = await pool.query('SELECT id, name, city FROM hospitals WHERE id = $1', [id]);
  return rows[0];
}
async function createHospital(h) {
  await pool.query('INSERT INTO hospitals (id, name, city) VALUES ($1, $2, $3)', [h.id, h.name, h.city || '']);
}

// =====================================================================
// Doctor schedules (hours, leave days, blocked ranges)
// =====================================================================
const DEFAULT_SCHEDULE = {
  workStart: '09:00',
  workEnd: '17:00',
  lunchStart: '13:00',
  lunchEnd: '14:00',
  slotsPerDay: 20,
  emergencyPercent: 20
};

// Always returns a full schedule object; doctors who never saved one get the defaults
async function getSchedule(doctorId) {
  const [s, leave, blocks] = await Promise.all([
    pool.query('SELECT * FROM doctor_schedules WHERE doctor_id = $1', [doctorId]),
    pool.query('SELECT date FROM doctor_leave WHERE doctor_id = $1 ORDER BY date', [doctorId]),
    pool.query('SELECT * FROM doctor_blocks WHERE doctor_id = $1 ORDER BY date, start_time', [doctorId])
  ]);
  const r = s.rows[0];
  return {
    doctorId,
    workStart: r ? r.work_start : DEFAULT_SCHEDULE.workStart,
    workEnd: r ? r.work_end : DEFAULT_SCHEDULE.workEnd,
    lunchStart: r ? r.lunch_start : DEFAULT_SCHEDULE.lunchStart,
    lunchEnd: r ? r.lunch_end : DEFAULT_SCHEDULE.lunchEnd,
    slotsPerDay: r ? r.slots_per_day : DEFAULT_SCHEDULE.slotsPerDay,
    emergencyPercent: r ? r.emergency_percent : DEFAULT_SCHEDULE.emergencyPercent,
    weeklyOffDays: r ? (r.weekly_off_days || []) : [],
    leaveDates: leave.rows.map(x => x.date),
    blockedSlots: blocks.rows.map(b => ({ id: b.id, date: b.date, start: b.start_time, end: b.end_time }))
  };
}

async function saveScheduleSettings(doctorId, s) {
  await pool.query(
    `INSERT INTO doctor_schedules (doctor_id, work_start, work_end, lunch_start, lunch_end, slots_per_day, emergency_percent, weekly_off_days)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::int[])
     ON CONFLICT (doctor_id) DO UPDATE SET
       work_start = EXCLUDED.work_start, work_end = EXCLUDED.work_end,
       lunch_start = EXCLUDED.lunch_start, lunch_end = EXCLUDED.lunch_end,
       slots_per_day = EXCLUDED.slots_per_day, emergency_percent = EXCLUDED.emergency_percent,
       weekly_off_days = EXCLUDED.weekly_off_days`,
    [doctorId, s.workStart, s.workEnd, s.lunchStart, s.lunchEnd, s.slotsPerDay, s.emergencyPercent, s.weeklyOffDays || []]
  );
}
async function addLeaveDate(doctorId, date) {
  await pool.query('INSERT INTO doctor_leave (doctor_id, date) VALUES ($1,$2) ON CONFLICT DO NOTHING', [doctorId, date]);
}
// Add many leave days in one go
async function addLeaveDates(doctorId, dates) {
  await pool.query(
    'INSERT INTO doctor_leave (doctor_id, date) SELECT $1, UNNEST($2::date[]) ON CONFLICT DO NOTHING',
    [doctorId, dates]
  );
}
async function removeLeaveDate(doctorId, date) {
  await pool.query('DELETE FROM doctor_leave WHERE doctor_id = $1 AND date = $2', [doctorId, date]);
}
async function addBlock(doctorId, id, date, start, end) {
  await pool.query(
    'INSERT INTO doctor_blocks (id, doctor_id, date, start_time, end_time) VALUES ($1,$2,$3,$4,$5)',
    [id, doctorId, date, start, end]
  );
}
async function removeBlock(doctorId, id) {
  await pool.query('DELETE FROM doctor_blocks WHERE doctor_id = $1 AND id = $2', [doctorId, id]);
}

// =====================================================================
// Appointments
// =====================================================================
async function listConfirmedForDay(doctorId, date) {
  const { rows } = await pool.query(
    "SELECT * FROM appointments WHERE doctor_id = $1 AND date = $2 AND status = 'confirmed'",
    [doctorId, date]
  );
  return rows.map(rowToAppt);
}

// Number of tokens issued for a doctor on a date (cancelled/rejected ones still count)
async function countTokensForDay(doctorId, date) {
  const { rows } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM appointments WHERE doctor_id = $1 AND date = $2',
    [doctorId, date]
  );
  return rows[0].n;
}

async function listForPatient(patientId) {
  const { rows } = await pool.query(
    'SELECT * FROM appointments WHERE patient_id = $1 ORDER BY date, time, token',
    [patientId]
  );
  return rows.map(rowToAppt);
}

async function listForDoctor(doctorId, days) {
  const { rows } = await pool.query(
    'SELECT * FROM appointments WHERE doctor_id = $1 AND date = ANY($2::date[]) ORDER BY date, time, token',
    [doctorId, days]
  );
  return rows.map(rowToAppt);
}

// Doctor: past appointments (before today) that were not cancelled / rejected = patients already seen
async function listHistoryForDoctor(doctorId, today) {
  const { rows } = await pool.query(
    `SELECT * FROM appointments
     WHERE doctor_id = $1 AND date < $2 AND status = 'confirmed'
     ORDER BY date DESC, time DESC, token DESC LIMIT 500`,
    [doctorId, today]
  );
  return rows.map(rowToAppt);
}

// Set a new status, but only if the appointment belongs to this user (as patient or doctor)
async function setStatus(id, status, ownerColumn, ownerId) {
  if (!['patient_id', 'doctor_id'].includes(ownerColumn)) throw new Error('bad owner column');
  const { rows } = await pool.query(
    `UPDATE appointments SET status = $1 WHERE id = $2 AND ${ownerColumn} = $3 RETURNING *`,
    [status, id, ownerId]
  );
  return rowToAppt(rows[0]);
}

// Book an appointment safely: everything happens in one transaction, and bookings for the same
// doctor + date are queued behind a lock, so two patients can't grab the same slot or token.
// `decide(dayAppointments)` receives ALL appointments for that doctor/date and returns either
//   { error, status }   -> booking refused, or
//   { appointment }     -> the appointment to insert (token is filled in for you)
async function bookAppointment(doctorId, date, decide) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${doctorId}|${date}`]);
    const { rows } = await client.query(
      'SELECT * FROM appointments WHERE doctor_id = $1 AND date = $2',
      [doctorId, date]
    );
    const result = decide(rows.map(rowToAppt));
    if (result.error) {
      await client.query('ROLLBACK');
      return result;
    }
    const a = result.appointment;
    a.token = rows.length + 1;
    await client.query(
      `INSERT INTO appointments
         (id, patient_id, patient_name, phone, doctor_id, doctor_name, specialty, date, time,
          reason, type, token, checklist, status, created_at, amount_paid, payment_method, payment_ref,
          hospital_id, hospital_name, end_time, patient_age, patient_gender, patient_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
      [a.id, a.patientId, a.patientName, a.phone, a.doctorId, a.doctorName, a.specialty, a.date, a.time,
       a.reason, a.type, a.token, JSON.stringify(a.checklist), a.status, a.createdAt,
       a.amountPaid || 0, a.paymentMethod || null, a.paymentRef || null,
       a.hospitalId || null, a.hospitalName || null,
       a.endTime || null, a.patientAge == null ? null : a.patientAge, a.patientGender || null, a.patientAddress || null]
    );
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      return { error: 'That time slot was just taken. Please pick another.', status: 409 };
    }
    throw err;
  } finally {
    client.release();
  }
}

// Admin: appointments across all hospitals, newest first, with optional filters
async function listAllAppointments({ date, hospitalId, status } = {}) {
  const where = [];
  const params = [];
  if (date) { params.push(date); where.push(`date = $${params.length}`); }
  if (hospitalId) { params.push(hospitalId); where.push(`hospital_id = $${params.length}`); }
  if (status) { params.push(status); where.push(`status = $${params.length}`); }
  const { rows } = await pool.query(
    `SELECT * FROM appointments ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY date DESC, time DESC, token DESC LIMIT 300`,
    params
  );
  return rows.map(rowToAppt);
}
// Change the status of any appointment (used by the admin)
async function setStatusById(id, status) {
  const { rows } = await pool.query('UPDATE appointments SET status = $1 WHERE id = $2 RETURNING *', [status, id]);
  return rowToAppt(rows[0]);
}
// Doctor: the patients who have booked with this doctor - limited details only (no email)
async function listPatientsOfDoctor(doctorId) {
  const { rows } = await pool.query(
    `SELECT patient_id AS id, patient_name AS name, MAX(phone) AS phone,
            COUNT(*) FILTER (WHERE status = 'confirmed')::int AS bookings,
            MAX(date) AS last_visit
     FROM appointments WHERE doctor_id = $1
     GROUP BY patient_id, patient_name ORDER BY MAX(date) DESC`,
    [doctorId]
  );
  return rows.map(r => ({ id: r.id, name: r.name, phone: r.phone || '', bookings: r.bookings, lastVisit: r.last_visit }));
}

// =====================================================================
// Queue ("Now serving")
// =====================================================================
async function getNowServing(doctorId, date) {
  const { rows } = await pool.query('SELECT now_serving FROM queue WHERE doctor_id = $1 AND date = $2', [doctorId, date]);
  return rows[0] ? rows[0].now_serving : 0;
}
async function advanceQueue(doctorId, date, totalTokens) {
  const { rows } = await pool.query(
    `INSERT INTO queue (doctor_id, date, now_serving) VALUES ($1, $2, LEAST(1, $3::int))
     ON CONFLICT (doctor_id, date) DO UPDATE SET now_serving = LEAST(queue.now_serving + 1, $3::int)
     RETURNING now_serving`,
    [doctorId, date, totalTokens]
  );
  return rows[0].now_serving;
}
async function resetQueue(doctorId, date) {
  const { rows } = await pool.query(
    `INSERT INTO queue (doctor_id, date, now_serving) VALUES ($1, $2, 0)
     ON CONFLICT (doctor_id, date) DO UPDATE SET now_serving = 0
     RETURNING now_serving`,
    [doctorId, date]
  );
  return rows[0].now_serving;
}

module.exports = {
  pool, initDb,
  // users
  findUserById, findUserByEmail, findDoctorById, listDoctors, listAllDoctors, createUser,
  findUserByInviteHash, setInviteToken, activateInvitedUser, deleteInvitedDoctor, setUserStatus, setDoctorExperience, hasAdmin, listPatients,
  // hospitals
  listHospitals, findHospital, createHospital,
  // schedules
  getSchedule, saveScheduleSettings, addLeaveDate, addLeaveDates, removeLeaveDate, addBlock, removeBlock,
  // appointments
  listConfirmedForDay, countTokensForDay, listForPatient, listForDoctor, setStatus, setStatusById, bookAppointment,
  listAllAppointments, listPatientsOfDoctor, listHistoryForDoctor,
  // queue
  getNowServing, advanceQueue, resetQueue
};
