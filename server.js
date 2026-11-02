require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const mailer = require('./mailer');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Lets async route handlers pass errors to Express instead of crashing
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------------- Date/time helpers ----------------
function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function todayStr() {
  return localDateStr(); // YYYY-MM-DD in the server's local time
}
function timeToMinutes(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}
function minutesToTime(m) {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// A doctor's day is offered to patients as "sessions" (time windows), not 30-minute slots.
// Example: work 9:00-18:00 with lunch 13:00-14:00  ->  sessions 9:00-13:00 and 14:00-18:00.
// Ad-hoc blocked ranges are cut out of the windows, and sessions that have (almost) ended today are hidden.
const MIN_SESSION_MINUTES = 30;
function computeSessions(schedule, date) {
  const workStart = timeToMinutes(schedule.workStart);
  const workEnd = timeToMinutes(schedule.workEnd);
  const lunchStart = Math.max(timeToMinutes(schedule.lunchStart), workStart);
  const lunchEnd = Math.min(timeToMinutes(schedule.lunchEnd), workEnd);

  let windows = [];
  if (lunchStart < lunchEnd) {
    if (workStart < lunchStart) windows.push([workStart, lunchStart]);
    if (lunchEnd < workEnd) windows.push([lunchEnd, workEnd]);
  } else {
    windows.push([workStart, workEnd]); // no lunch break inside working hours
  }

  for (const b of schedule.blockedSlots.filter(x => x.date === date)) {
    const bs = timeToMinutes(b.start);
    const be = timeToMinutes(b.end);
    windows = windows.flatMap(([s, e]) => {
      if (be <= s || bs >= e) return [[s, e]];
      const parts = [];
      if (bs > s) parts.push([s, bs]);
      if (be < e) parts.push([be, e]);
      return parts;
    });
  }

  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const isToday = date === todayStr();
  return windows
    .filter(([s, e]) => e - s >= MIN_SESSION_MINUTES)
    .filter(([s, e]) => !isToday || e - nowMin >= MIN_SESSION_MINUTES)
    .map(([s, e]) => ({ start: minutesToTime(s), end: minutesToTime(e) }));
}

// ---------------- Password hashing (no external deps) ----------------
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(password, salt, hash) {
  const check = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(check), Buffer.from(hash));
}

// ---------------- In-memory session tokens ----------------
const sessions = new Map(); // token -> userId (resets on server restart — fine for a demo app)
function createToken(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, userId);
  return token;
}
function publicUser(u) {
  const { passwordHash, salt, ...rest } = u;
  return rest;
}

const requireAuth = wrap(async (req, res, next) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const userId = token && sessions.get(token);
  if (!userId) return res.status(401).json({ error: 'Not authenticated. Please log in.' });
  const user = await db.findUserById(userId);
  if (!user) return res.status(401).json({ error: 'Session invalid. Please log in again.' });
  if (user.status !== 'active') {
    sessions.delete(token);
    return res.status(401).json({ error: 'This account is not active. Please contact the hospital administration.' });
  }
  req.user = user;
  next();
});

// Allow one or more roles, e.g. requireRole('patient', 'admin')
function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'You do not have permission to do this.' });
    }
    next();
  };
}
const adminOnly = [requireAuth, requireRole('admin')];

// ---------------- Doctor schedule helpers ----------------
// (schedules themselves live in PostgreSQL - see db.getSchedule)
function emergencyCapFor(schedule) {
  return Math.ceil(schedule.slotsPerDay * (schedule.emergencyPercent / 100));
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// Weekday number (0 = Sunday ... 6 = Saturday) of a 'YYYY-MM-DD' date string
function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
// Is the doctor off on this date, either on a specific leave day or a weekly day off?
function offReason(schedule, date) {
  if (schedule.leaveDates.includes(date)) return 'leave';
  if ((schedule.weeklyOffDays || []).includes(weekdayOf(date))) return 'weekly';
  return null;
}

// ---------------- Booking fee ----------------
// NOTE: this is a DEMO checkout - it records a payment but does not charge real money.
// To take real payments, connect a gateway (Razorpay, Stripe, PayU...) and only call
// db.bookAppointment after the gateway confirms the payment.
const APPOINTMENT_FEE_INR = 100;
const PAYMENT_METHODS = ['upi', 'card', 'netbanking'];

// Patients can book from today up to this many days (today counts as day 1)
const BOOKING_WINDOW_DAYS = 7;
function lastBookableDate() {
  const d = new Date();
  d.setDate(d.getDate() + BOOKING_WINDOW_DAYS - 1);
  return localDateStr(d);
}

app.get('/api/config', (req, res) => {
  res.json({
    appointmentFee: APPOINTMENT_FEE_INR, currency: 'INR', demoPayments: true,
    bookingWindowDays: BOOKING_WINDOW_DAYS, firstBookableDate: todayStr(), lastBookableDate: lastBookableDate()
  });
});

// Basic format checks so bad input gets a clear 400 instead of a database error
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v));
const isTime = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

// ---------------- Pre-appointment checklist ----------------
function getChecklist(specialty) {
  const s = (specialty || '').toLowerCase();
  if (s.includes('cardio')) {
    return [
      'Avoid caffeine for 24 hours before your visit',
      'Bring a list of your current medications',
      'Wear loose, comfortable clothing (for ECG electrodes if needed)'
    ];
  }
  if (s.includes('ortho')) {
    return [
      'Bring any previous X-rays, MRI or scan reports',
      'Wear comfortable clothing that allows joint movement',
      'Bring a list of your current medications'
    ];
  }
  if (s.includes('derma')) {
    return [
      'Avoid makeup or lotion on the affected area before your visit',
      'Bring a list of skincare products you currently use'
    ];
  }
  if (s.includes('pediatr')) {
    return [
      "Bring your child's vaccination record",
      'Note down symptoms and when they started'
    ];
  }
  if (s.includes('lab') || s.includes('patholog') || s.includes('blood')) {
    return [
      'Fasting required for 8 hours before the test (water is fine)',
      'Bring a valid photo ID',
      'Avoid strenuous exercise before the test'
    ];
  }
  if (s.includes('general') || s.includes('medicine')) {
    return [
      'Bring a list of your current medications',
      'Note down your symptoms and when they started'
    ];
  }
  return [
    'Arrive 10 minutes early to complete any paperwork',
    'Bring a valid photo ID and insurance information (if applicable)'
  ];
}

app.get('/api/checklist', (req, res) => {
  res.json({ checklist: getChecklist(req.query.specialty || '') });
});

// ---------------- Auth routes ----------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9+\-\s()]{7,20}$/;
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const INVITE_DAYS = 7;

// Patients register themselves here.
// Doctors can only join by invitation from an admin; admin accounts are created by the server owner (.env).
app.post('/api/auth/signup', wrap(async (req, res) => {
  if (req.body.role && req.body.role !== 'patient') {
    return res.status(403).json({ error: 'Only patients can sign up here. Doctor accounts are created by invitation from the hospital administration.' });
  }
  const { name, email, password, phone } = req.body;
  if (![name, email, password, phone].every(v => typeof v === 'string' && v.trim())) {
    return res.status(400).json({ error: 'Name, email, phone number and password are required.' });
  }
  if (!EMAIL_RE.test(email.trim())) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (!PHONE_RE.test(phone.trim())) return res.status(400).json({ error: 'Please enter a valid phone number.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

  if (await db.findUserByEmail(email.trim())) {
    return res.status(409).json({ error: 'An account with that email already exists.' });
  }

  const { salt, hash } = hashPassword(password);
  const user = {
    id: Date.now().toString(),
    name: name.trim().slice(0, 100),
    email: email.trim(),
    passwordHash: hash,
    salt,
    role: 'patient',
    phone: phone.trim(),
    status: 'active',
    createdAt: new Date().toISOString()
  };
  try {
    await db.createUser(user);
  } catch (err) {
    if (err.code === '23505') { // unique violation (email already used)
      return res.status(409).json({ error: 'An account with that email already exists.' });
    }
    throw err;
  }

  const token = createToken(user.id);
  res.status(201).json({ token, user: publicUser(await db.findUserById(user.id)) });
}));

// Log in (patients, doctors and admins all use this)
app.post('/api/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password are required.' });

  const user = await db.findUserByEmail(String(email).trim());
  if (user && user.status === 'invited') {
    return res.status(403).json({ error: 'Your account has not been activated yet. Please use the invitation link sent to your email to set your password.' });
  }
  if (!user || !user.passwordHash || !verifyPassword(String(password), user.salt, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  if (user.status === 'suspended') {
    return res.status(403).json({ error: 'This account has been suspended. Please contact the hospital administration.' });
  }

  const token = createToken(user.id);
  res.json({ token, user: publicUser(user) });
}));

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json(publicUser(req.user));
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  const token = (req.headers.authorization || '').slice(7);
  sessions.delete(token);
  res.json({ ok: true });
});

// ---------------- Doctor invitations ----------------

const INVITE_ERROR = 'This invitation link is invalid or has expired. Please ask the hospital administration to send a new one.';

// The doctor opens the emailed link: show who the invitation is for
app.get('/api/invitations/:token', wrap(async (req, res) => {
  const user = await db.findUserByInviteHash(sha256(req.params.token));
  if (!user) return res.status(404).json({ error: INVITE_ERROR });
  res.json({
    name: user.name,
    email: user.email,
    specialty: user.specialty,
    qualifications: user.qualifications || '',
    hospitalName: user.hospitalName
  });
}));

// The doctor sets a password -> the account becomes active and they are logged in
app.post('/api/invitations/:token/accept', wrap(async (req, res) => {
  const user = await db.findUserByInviteHash(sha256(req.params.token));
  if (!user) return res.status(404).json({ error: INVITE_ERROR });

  const { password } = req.body;
  if (typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  const { salt, hash } = hashPassword(password);
  if (!(await db.activateInvitedUser(user.id, hash, salt))) {
    return res.status(409).json({ error: 'This invitation has already been used.' });
  }
  res.json({ token: createToken(user.id), user: publicUser(await db.findUserById(user.id)) });
}));

// ---------------- Hospitals & doctors ----------------

// Public list of hospitals (home page and booking form)
app.get('/api/hospitals', wrap(async (req, res) => {
  res.json(await db.listHospitals());
}));

// Admin: add a hospital
app.post('/api/hospitals', adminOnly, wrap(async (req, res) => {
  const { name, city } = req.body;
  if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Hospital name is required.' });
  const hospital = {
    id: crypto.randomBytes(6).toString('hex'),
    name: name.trim().slice(0, 120),
    city: typeof city === 'string' ? city.trim().slice(0, 80) : ''
  };
  try {
    await db.createHospital(hospital);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That hospital is already registered.' });
    throw err;
  }
  res.status(201).json(hospital);
}));

// Active doctors - pass ?hospitalId=... to get only the doctors of one hospital
app.get('/api/doctors', wrap(async (req, res) => {
  const doctors = (await db.listDoctors(req.query.hospitalId ? String(req.query.hospitalId) : null))
    .map(u => ({
      id: u.id, name: u.name, specialty: u.specialty, qualifications: u.qualifications || '', experienceYears: u.experienceYears,
      hospitalId: u.hospitalId, hospitalName: u.hospitalName
    }));
  res.json(doctors);
}));

// ---------------- Doctor schedule & leave management ----------------
// A doctor manages their own schedule; an admin can manage any doctor's (by sending doctorId).
const scheduleEditors = [requireAuth, requireRole('doctor', 'admin')];
async function scheduleOwnerId(req, res) {
  if (req.user.role === 'doctor') return req.user.id;
  const id = String((req.body && req.body.doctorId) || req.query.doctorId || '');
  const doctor = id ? await db.findDoctorById(id) : null;
  if (!doctor) { res.status(400).json({ error: 'Please choose a doctor.' }); return null; }
  return doctor.id;
}

// Public: anyone booking needs to see a doctor's hours / leave days
app.get('/api/schedule/:doctorId', wrap(async (req, res) => {
  res.json(await db.getSchedule(req.params.doctorId));
}));

// Doctor: update working hours / lunch break / slot capacity
app.put('/api/schedule', scheduleEditors, wrap(async (req, res) => {
  const doctorId = await scheduleOwnerId(req, res);
  if (!doctorId) return;
  const current = await db.getSchedule(doctorId);
  const { workStart, workEnd, lunchStart, lunchEnd, slotsPerDay, emergencyPercent, weeklyOffDays } = req.body;

  if (weeklyOffDays !== undefined) {
    const ok = Array.isArray(weeklyOffDays) && weeklyOffDays.every(n => Number.isInteger(n) && n >= 0 && n <= 6);
    if (!ok) return res.status(400).json({ error: 'weeklyOffDays must be a list of weekday numbers 0-6.' });
  }

  const updated = {
    ...current,
    weeklyOffDays: weeklyOffDays !== undefined ? [...new Set(weeklyOffDays)].sort() : current.weeklyOffDays,
    workStart: workStart || current.workStart,
    workEnd: workEnd || current.workEnd,
    lunchStart: lunchStart || current.lunchStart,
    lunchEnd: lunchEnd || current.lunchEnd,
    slotsPerDay: slotsPerDay ? Number(slotsPerDay) : current.slotsPerDay,
    emergencyPercent: emergencyPercent !== undefined && emergencyPercent !== '' ? Number(emergencyPercent) : current.emergencyPercent
  };

  if (![updated.workStart, updated.workEnd, updated.lunchStart, updated.lunchEnd].every(isTime)) {
    return res.status(400).json({ error: 'Times must be in HH:MM format.' });
  }
  if (timeToMinutes(updated.workStart) >= timeToMinutes(updated.workEnd)) {
    return res.status(400).json({ error: 'Work start must be before work end.' });
  }
  if (!Number.isInteger(updated.slotsPerDay) || updated.slotsPerDay < 1) {
    return res.status(400).json({ error: 'Slots per day must be a whole number of at least 1.' });
  }
  if (!Number.isInteger(updated.emergencyPercent) || updated.emergencyPercent < 0 || updated.emergencyPercent > 100) {
    return res.status(400).json({ error: 'Emergency reserve must be between 0 and 100.' });
  }

  await db.saveScheduleSettings(doctorId, updated);
  res.json(await db.getSchedule(doctorId));
}));

// Doctor: mark a leave day
app.post('/api/schedule/leave', scheduleEditors, wrap(async (req, res) => {
  const doctorId = await scheduleOwnerId(req, res);
  if (!doctorId) return;
  // Accepts one date ({ date }) or many at once ({ dates: [...] })
  const dates = Array.isArray(req.body.dates) ? req.body.dates : [req.body.date];
  if (!dates.length || dates.length > 366 || !dates.every(isDate)) {
    return res.status(400).json({ error: 'Provide between 1 and 366 valid dates (YYYY-MM-DD).' });
  }
  await db.addLeaveDates(doctorId, [...new Set(dates)]);
  res.json(await db.getSchedule(doctorId));
}));

// Doctor: remove a leave day
app.delete('/api/schedule/leave/:date', scheduleEditors, wrap(async (req, res) => {
  const doctorId = await scheduleOwnerId(req, res);
  if (!doctorId) return;
  if (!isDate(req.params.date)) return res.status(400).json({ error: 'A valid date is required.' });
  await db.removeLeaveDate(doctorId, req.params.date);
  res.json(await db.getSchedule(doctorId));
}));

// Doctor: block an ad-hoc time range on a given date
app.post('/api/schedule/block', scheduleEditors, wrap(async (req, res) => {
  const doctorId = await scheduleOwnerId(req, res);
  if (!doctorId) return;
  const { date, start, end } = req.body;
  if (!isDate(date) || !isTime(start) || !isTime(end)) {
    return res.status(400).json({ error: 'date, start and end are required.' });
  }
  if (timeToMinutes(start) >= timeToMinutes(end)) {
    return res.status(400).json({ error: 'start must be before end.' });
  }
  await db.addBlock(doctorId, crypto.randomBytes(8).toString('hex'), date, start, end);
  res.json(await db.getSchedule(doctorId));
}));

// Doctor: remove a blocked time range
app.delete('/api/schedule/block/:id', scheduleEditors, wrap(async (req, res) => {
  const doctorId = await scheduleOwnerId(req, res);
  if (!doctorId) return;
  await db.removeBlock(doctorId, req.params.id);
  res.json(await db.getSchedule(doctorId));
}));

// ---------------- Availability (slots, incl. emergency reservation) ----------------

app.get('/api/availability', wrap(async (req, res) => {
  const { doctorId, date } = req.query;
  if (!doctorId || !date) return res.status(400).json({ error: 'doctorId and date are required.' });
  if (!isDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });

  const doctor = await db.findDoctorById(doctorId);
  if (!doctor || doctor.status !== 'active') return res.status(404).json({ error: 'Doctor not found.' });

  if (date < todayStr() || date > lastBookableDate()) {
    return res.json({ outOfWindow: true, bookingWindowDays: BOOKING_WINDOW_DAYS, lastBookableDate: lastBookableDate(), sessions: [] });
  }

  const schedule = await db.getSchedule(doctorId);
  const off = offReason(schedule, date);
  const isLeave = off !== null;
  const isWeeklyOff = off === 'weekly';
  const isToday = date === todayStr();
  const emergencyCap = emergencyCapFor(schedule);
  const normalCap = Math.max(0, schedule.slotsPerDay - emergencyCap);

  const dayAppts = await db.listConfirmedForDay(doctorId, date);
  const normalBooked = dayAppts.filter(a => a.type !== 'emergency').length;
  const emergencyBooked = dayAppts.filter(a => a.type === 'emergency').length;

  const sessions = isLeave ? [] : computeSessions(schedule, date);

  res.json({
    isLeave,
    isWeeklyOff,
    weekdayName: WEEKDAY_NAMES[weekdayOf(date)],
    isToday,
    sessions,
    workStart: schedule.workStart,
    workEnd: schedule.workEnd,
    lunchStart: schedule.lunchStart,
    lunchEnd: schedule.lunchEnd,
    slotsPerDay: schedule.slotsPerDay,
    emergencyCap,
    normalCap,
    normalBooked,
    emergencyBooked,
    normalRemaining: Math.max(0, normalCap - normalBooked),
    emergencyRemaining: isToday ? Math.max(0, emergencyCap - emergencyBooked) : 0,
    blockedSlots: schedule.blockedSlots.filter(b => b.date === date)
  });
}));

// ---------------- Token / queue system ----------------

app.get('/api/queue', wrap(async (req, res) => {
  const { doctorId, date } = req.query;
  if (!doctorId || !date) return res.status(400).json({ error: 'doctorId and date are required.' });
  if (!isDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });

  const [totalTokens, nowServing] = await Promise.all([
    db.countTokensForDay(doctorId, date),
    db.getNowServing(doctorId, date)
  ]);
  res.json({ nowServing, totalTokens });
}));

app.patch('/api/queue/next', requireAuth, requireRole('doctor'), wrap(async (req, res) => {
  const date = req.body.date || todayStr();
  if (!isDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
  const totalTokens = await db.countTokensForDay(req.user.id, date);
  const nowServing = await db.advanceQueue(req.user.id, date, totalTokens);
  res.json({ nowServing, totalTokens });
}));

app.patch('/api/queue/reset', requireAuth, requireRole('doctor'), wrap(async (req, res) => {
  const date = req.body.date || todayStr();
  if (!isDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
  const [totalTokens, nowServing] = await Promise.all([
    db.countTokensForDay(req.user.id, date),
    db.resetQueue(req.user.id, date)
  ]);
  res.json({ nowServing, totalTokens });
}));

// ---------------- Appointments ----------------

// Patient books an appointment
app.post('/api/appointments', requireAuth, requireRole('patient', 'admin'), wrap(async (req, res) => {
  const { doctorId, date, time, reason, type, paymentMethod, patientFullName, patientAge, patientGender, patientAddress } = req.body;
  if (!doctorId || !date || !time) {
    return res.status(400).json({ error: 'doctorId, date and time are required.' });
  }
  const allowedMethods = req.user.role === 'admin' ? [...PAYMENT_METHODS, 'cash'] : PAYMENT_METHODS;
  if (!allowedMethods.includes(paymentMethod)) {
    return res.status(402).json({ error: `Payment of ₹${APPOINTMENT_FEE_INR} is required to book an appointment.` });
  }
  if (!isDate(date) || !isTime(time)) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD and time must be HH:MM.' });
  }
  if (date < todayStr()) return res.status(400).json({ error: 'Please choose today or a future date.' });
  if (date > lastBookableDate()) {
    return res.status(400).json({ error: `Appointments can be booked up to ${BOOKING_WINDOW_DAYS} days ahead (until ${lastBookableDate()}).` });
  }

  // Details of the person who will be seen by the doctor (may be a family member)
  const fullName = typeof patientFullName === 'string' ? patientFullName.trim() : '';
  const address = typeof patientAddress === 'string' ? patientAddress.trim() : '';
  const age = Number(patientAge);
  const gender = typeof patientGender === 'string' ? patientGender.toLowerCase() : '';
  if (!fullName) return res.status(400).json({ error: "Please enter the patient's full name." });
  if (String(patientAge ?? '').trim() === '' || !Number.isInteger(age) || age < 0 || age > 120) {
    return res.status(400).json({ error: 'Please enter a valid age (0-120).' });
  }
  if (!['male', 'female', 'other'].includes(gender)) return res.status(400).json({ error: "Please select the patient's gender." });
  if (!address) return res.status(400).json({ error: "Please enter the patient's address." });

  const apptType = type === 'emergency' ? 'emergency' : 'normal';

  // Patients book for themselves; an admin books on behalf of a chosen patient
  let patient = req.user;
  if (req.user.role === 'admin') {
    patient = req.body.patientId ? await db.findUserById(String(req.body.patientId)) : null;
    if (!patient || patient.role !== 'patient' || patient.status !== 'active') {
      return res.status(400).json({ error: 'Please choose a patient.' });
    }
  }

  const doctor = await db.findDoctorById(doctorId);
  if (!doctor || doctor.status !== 'active') return res.status(400).json({ error: 'Doctor not found.' });
  if (req.body.hospitalId && req.body.hospitalId !== doctor.hospitalId) {
    return res.status(400).json({ error: 'That doctor does not work at the selected hospital.' });
  }

  const schedule = await db.getSchedule(doctorId);

  // 1. Leave day / weekly day off check
  const off = offReason(schedule, date);
  if (off === 'weekly') {
    return res.status(409).json({ error: `${doctor.name} does not see patients on ${WEEKDAY_NAMES[weekdayOf(date)]}s.` });
  }
  if (off === 'leave') {
    return res.status(409).json({ error: `${doctor.name} is on leave on ${date}.` });
  }

  // 2. The chosen time must be one of the doctor's available sessions that day
  //    (working hours, lunch break and blocked ranges are already taken into account)
  const session = computeSessions(schedule, date).find(x => x.start === time);
  if (!session) {
    return res.status(409).json({ error: `That time is not available with ${doctor.name} on ${date}. Please choose one of the listed options.` });
  }

  const emergencyCap = emergencyCapFor(schedule);
  const normalCap = Math.max(0, schedule.slotsPerDay - emergencyCap);

  // 3. Capacity check and the insert happen together, inside one locked transaction,
  //    so two patients can't take the last place or get the same token.
  const result = await db.bookAppointment(doctorId, date, (dayAppts) => {
    const dayConfirmed = dayAppts.filter(a => a.status === 'confirmed');

    if (apptType === 'emergency') {
      if (date !== todayStr()) {
        return { error: 'Emergency slots can only be booked for today.', status: 409 };
      }
      const emergencyBooked = dayConfirmed.filter(a => a.type === 'emergency').length;
      if (emergencyBooked >= emergencyCap) {
        return { error: `No emergency slots left with ${doctor.name} today.`, status: 409 };
      }
    } else {
      const normalBooked = dayConfirmed.filter(a => a.type !== 'emergency').length;
      if (normalBooked >= normalCap) {
        return { error: `${doctor.name} is fully booked for regular slots on ${date}.`, status: 409 };
      }
    }

    return {
      appointment: {
        id: Date.now().toString() + crypto.randomBytes(2).toString('hex'),
        patientId: patient.id,
        patientName: fullName.slice(0, 100),
        patientAge: age,
        patientGender: gender,
        patientAddress: address.slice(0, 300),
        phone: patient.phone || '',
        doctorId: doctor.id,
        doctorName: doctor.name,
        specialty: doctor.specialty,
        hospitalId: doctor.hospitalId,
        hospitalName: doctor.hospitalName,
        date,
        time: session.start,
        endTime: session.end,
        reason: reason || '',
        type: apptType,
        token: 0, // assigned inside bookAppointment
        checklist: getChecklist(doctor.specialty),
        status: 'confirmed', // confirmed | rejected | cancelled
        amountPaid: APPOINTMENT_FEE_INR,
        paymentMethod,
        paymentRef: 'DEMO-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
        createdAt: new Date().toISOString()
      }
    };
  });

  if (result.error) return res.status(result.status).json({ error: result.error });
  res.status(201).json(result.appointment);
}));

// Patient: view their own appointments
app.get('/api/appointments/mine', requireAuth, requireRole('patient'), wrap(async (req, res) => {
  res.json(await db.listForPatient(req.user.id));
}));

// Cancel an appointment: a patient their own, a doctor their assigned ones, an admin any
app.patch('/api/appointments/:id/cancel', requireAuth, wrap(async (req, res) => {
  let appt;
  if (req.user.role === 'patient') appt = await db.setStatus(req.params.id, 'cancelled', 'patient_id', req.user.id);
  else if (req.user.role === 'doctor') appt = await db.setStatus(req.params.id, 'cancelled', 'doctor_id', req.user.id);
  else appt = await db.setStatusById(req.params.id, 'cancelled');
  if (!appt) return res.status(404).json({ error: 'Appointment not found.' });
  res.json(appt);
}));

// Doctor: view appointments booked with them, filtered by date range
app.get('/api/appointments/doctor', requireAuth, requireRole('doctor'), wrap(async (req, res) => {
  const range = req.query.range === '7days' ? 7 : 1;
  const days = [];
  for (let i = 0; i < range; i++) {
    const d = new Date();
    d.setDate(d.getDate() + i);
    days.push(localDateStr(d));
  }
  res.json({ days, appointments: await db.listForDoctor(req.user.id, days) });
}));

// Doctor: history = patients already seen (past, confirmed appointments), newest first
app.get('/api/appointments/doctor/history', requireAuth, requireRole('doctor'), wrap(async (req, res) => {
  res.json(await db.listHistoryForDoctor(req.user.id, todayStr()));
}));

// Doctor: reject an appointment booked with them
app.patch('/api/appointments/:id/reject', requireAuth, requireRole('doctor'), wrap(async (req, res) => {
  const appt = await db.setStatus(req.params.id, 'rejected', 'doctor_id', req.user.id);
  if (!appt) return res.status(404).json({ error: 'Appointment not found.' });
  res.json(appt);
}));

// Doctor: "Manage patients - limited" = see only the patients who booked with them, basic details only
app.get('/api/doctor/patients', requireAuth, requireRole('doctor'), wrap(async (req, res) => {
  res.json(await db.listPatientsOfDoctor(req.user.id));
}));

// ---------------- Admin ----------------

function baseUrl(req) {
  return (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}
function newInvite(req) {
  const token = crypto.randomBytes(32).toString('hex');
  return {
    hash: sha256(token),
    expires: new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000),
    link: `${baseUrl(req)}/?invite=${token}`
  };
}

app.get('/api/admin/doctors', adminOnly, wrap(async (req, res) => {
  res.json((await db.listAllDoctors()).map(publicUser));
}));

// Create a doctor profile and send the doctor an invitation link
app.post('/api/admin/doctors', adminOnly, wrap(async (req, res) => {
  const { name, email, phone, specialty, qualifications, hospitalId } = req.body;
  const expRaw = req.body.experienceYears;
  const experienceYears = expRaw === undefined || expRaw === null || expRaw === '' ? null : Number(expRaw);
  if (experienceYears !== null && (!Number.isInteger(experienceYears) || experienceYears < 0 || experienceYears > 70)) {
    return res.status(400).json({ error: 'Work experience must be a whole number of years (0-70).' });
  }
  const workStart = req.body.workStart || '09:00';
  const workEnd = req.body.workEnd || '17:00';

  if (![name, email, specialty].every(v => typeof v === 'string' && v.trim())) {
    return res.status(400).json({ error: 'Name, email and specialization are required.' });
  }
  if (!EMAIL_RE.test(email.trim())) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (!isTime(workStart) || !isTime(workEnd) || timeToMinutes(workStart) >= timeToMinutes(workEnd)) {
    return res.status(400).json({ error: 'Working hours are invalid (start must be before end).' });
  }
  const hospital = await db.findHospital(String(hospitalId || ''));
  if (!hospital) return res.status(400).json({ error: 'Please choose a hospital.' });
  if (await db.findUserByEmail(email.trim())) {
    return res.status(409).json({ error: 'An account with that email already exists.' });
  }

  const invite = newInvite(req);
  const doctor = {
    id: Date.now().toString() + crypto.randomBytes(2).toString('hex'),
    name: name.trim().slice(0, 100),
    email: email.trim(),
    role: 'doctor',
    specialty: specialty.trim().slice(0, 100),
    qualifications: typeof qualifications === 'string' ? qualifications.trim().slice(0, 200) : '',
    experienceYears,
    phone: typeof phone === 'string' ? phone.trim().slice(0, 30) : '',
    hospitalId: hospital.id,
    status: 'invited',
    inviteTokenHash: invite.hash,
    inviteExpiresAt: invite.expires,
    createdAt: new Date().toISOString()
  };
  try {
    await db.createUser(doctor);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'An account with that email already exists.' });
    throw err;
  }
  const defaults = await db.getSchedule(doctor.id);
  await db.saveScheduleSettings(doctor.id, { ...defaults, workStart, workEnd });

  const mail = await mailer.sendDoctorInvitation({ to: doctor.email, name: doctor.name, hospitalName: hospital.name, link: invite.link });
  res.status(201).json({
    doctor: publicUser(await db.findUserById(doctor.id)),
    inviteLink: invite.link,
    emailSent: mail.sent,
    emailNote: mail.reason || null
  });
}));

// Set / correct a doctor's work experience (years)
app.patch('/api/admin/doctors/:id/experience', adminOnly, wrap(async (req, res) => {
  const raw = req.body.experienceYears;
  const years = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isInteger(years) || years < 0 || years > 70) {
    return res.status(400).json({ error: 'Work experience must be a whole number of years (0-70).' });
  }
  if (!(await db.setDoctorExperience(req.params.id, years))) return res.status(404).json({ error: 'Doctor not found.' });
  res.json({ ok: true, experienceYears: years });
}));

// Send a fresh invitation link (e.g. the first one expired or got lost)
app.post('/api/admin/doctors/:id/resend-invite', adminOnly, wrap(async (req, res) => {
  const doctor = await db.findDoctorById(req.params.id);
  if (!doctor || doctor.status !== 'invited') {
    return res.status(404).json({ error: 'This doctor has no pending invitation.' });
  }
  const invite = newInvite(req);
  await db.setInviteToken(doctor.id, invite.hash, invite.expires);
  const mail = await mailer.sendDoctorInvitation({ to: doctor.email, name: doctor.name, hospitalName: doctor.hospitalName, link: invite.link });
  res.json({ inviteLink: invite.link, emailSent: mail.sent, emailNote: mail.reason || null });
}));

// Withdraw an invitation that was never accepted
app.delete('/api/admin/doctors/:id/invite', adminOnly, wrap(async (req, res) => {
  if (!(await db.deleteInvitedDoctor(req.params.id))) {
    return res.status(404).json({ error: 'This doctor has no pending invitation.' });
  }
  res.json({ ok: true });
}));

// Account permissions: suspend or reactivate a patient / doctor account
app.patch('/api/admin/users/:id/status', adminOnly, wrap(async (req, res) => {
  const { status } = req.body;
  if (!['active', 'suspended'].includes(status)) return res.status(400).json({ error: 'status must be "active" or "suspended".' });
  if (!(await db.setUserStatus(req.params.id, status))) {
    return res.status(404).json({ error: 'That account was not found or cannot be changed.' });
  }
  if (status === 'suspended') { // log them out everywhere straight away
    for (const [token, userId] of sessions) if (userId === req.params.id) sessions.delete(token);
  }
  res.json({ ok: true, status });
}));

app.get('/api/admin/patients', adminOnly, wrap(async (req, res) => {
  res.json(await db.listPatients());
}));

app.get('/api/admin/appointments', adminOnly, wrap(async (req, res) => {
  const { date, hospitalId, status } = req.query;
  if (date && !isDate(String(date))) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
  if (status && !['confirmed', 'rejected', 'cancelled'].includes(String(status))) {
    return res.status(400).json({ error: 'Invalid status filter.' });
  }
  res.json(await db.listAllAppointments({
    date: date ? String(date) : null,
    hospitalId: hospitalId ? String(hospitalId) : null,
    status: status ? String(status) : null
  }));
}));

// Error handler for anything thrown inside async routes (e.g. database problems)
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Server error. Please try again.' });
});

// Admin accounts can't be created from the website. The first one comes from ADMIN_EMAIL / ADMIN_PASSWORD in .env
async function ensureAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim();
  const password = process.env.ADMIN_PASSWORD || '';
  if (email && password) {
    if (password.length < 8) {
      console.warn('ADMIN_PASSWORD must be at least 8 characters - admin account was not created.');
      return;
    }
    const existing = await db.findUserByEmail(email);
    if (existing) {
      if (existing.role !== 'admin') console.warn(`ADMIN_EMAIL (${email}) already belongs to a ${existing.role} account - admin was not created.`);
      return;
    }
    const { salt, hash } = hashPassword(password);
    await db.createUser({
      id: Date.now().toString(),
      name: process.env.ADMIN_NAME || 'Administrator',
      email,
      passwordHash: hash,
      salt,
      role: 'admin',
      phone: '',
      status: 'active',
      createdAt: new Date().toISOString()
    });
    console.log(`Admin account created for ${email}. You can now remove ADMIN_PASSWORD from .env.`);
  } else if (!(await db.hasAdmin())) {
    console.warn('No admin account exists yet. Add ADMIN_EMAIL and ADMIN_PASSWORD to your .env file and restart to create one.');
  }
}

// Connect to PostgreSQL first, then start the web server
db.initDb()
  .then(ensureAdmin)
  .then(() => {
    app.listen(PORT, () => {
      console.log('Connected to PostgreSQL.');
      console.log(`Hospital appointment system running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Could not connect to PostgreSQL:', err.message);
    console.error('Check the DB_* values in your .env file and that PostgreSQL is running.');
    process.exit(1);
  });
