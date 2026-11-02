# Hospital Appointment System (multi-hospital)

Full-stack appointment booking app with separate **patient** and **doctor** accounts.
Node.js + Express backend, plain HTML/CSS/JS frontend. All data (accounts, appointments,
doctor schedules, leave days and the live queue) is stored in PostgreSQL.

## Features

### Hospitals
- The system supports **multiple hospitals**, each with its own doctors
- Patients first choose a **hospital**, then a **doctor from that hospital only**
- An admin assigns each doctor to a hospital when creating their profile, and adds new hospitals
- On first start three starter hospitals are created, and any existing doctors/appointments
  are attached to "City Hospital"
- The home page lists all hospitals with their doctor counts; clicking a hospital opens a page with
  its doctors (name, specialization, qualifications and **work experience**)

### Accounts and permissions

There are three kinds of account:

| | Patient | Doctor | Admin |
|---|---|---|---|
| How they get an account | Sign up themselves (name, email, phone, password) | **By invitation** - an admin creates their profile and they set a password from an emailed link | **Restricted** - created from `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `.env` |
| Book appointment | Yes | No | Yes (on behalf of a patient) |
| View appointments | Own | Assigned to them | All |
| Cancel appointment | Own | Assigned to them | Any |
| Set availability | No | Yes (own) | Yes (any doctor) |
| Add doctors | No | No | Yes |
| Add hospitals | No | No | Yes |
| Manage patients | No | Limited (only patients who booked with them: name, phone, bookings) | Yes (view, suspend / reactivate) |

**Adding a doctor (admin):** Admin -> Doctors -> fill in name, email, specialization, qualifications, hospital and
timings -> *Create profile & send invitation*. The doctor gets a link (valid 7 days, usable once), sets a password,
and the account becomes **Active**. Admins can resend or withdraw a pending invitation, and suspend or
reactivate any doctor or patient account (suspended accounts are logged out and can't log in).

**Emails:** invitation emails are sent only if the `SMTP_*` settings are filled in `.env`. Without them the admin
is shown the invitation link on screen to send to the doctor themselves.


- Sign up / log in as a **Patient** or a **Doctor**
- Passwords are salted + hashed (Node's built-in `crypto.scrypt`, no extra dependencies)

### Patients
- Book an appointment with any registered doctor, **from today up to 7 days ahead** (the window is
  `BOOKING_WINDOW_DAYS` in `server.js`)
- Pick a **session** instead of a single time: if a doctor works 9:00-18:00 with lunch 13:00-14:00, the patient
  sees two options - *9:00 AM - 1:00 PM* and *2:00 PM - 6:00 PM*. Blocked hours are cut out of the sessions
  automatically, and patients are seen in token order within a session
- Enter the patient's **full name, age, gender and address** when booking (the name is pre-filled and can be
  changed, e.g. when booking for a family member)
- See live slot availability (regular + emergency) before booking
- Get a customized **pre-appointment checklist** based on the doctor's specialty
  (e.g. fasting instructions for lab tests, "bring previous X-rays" for Orthopedics)
- Receive a unique **token number** for every booking
- Download an **.ics calendar file** or use a **1-click "Add to Google Calendar" link**
  right after booking
- See a live **"Now Serving: Token #X"** status next to each upcoming appointment
- View appointment status (confirmed / rejected / cancelled) and cancel their own bookings

### Doctors
- Dashboard showing appointment counts for **Today** and the **Next 7 Days**
- **History** tab: every past patient the doctor has seen (newest first), with a name search
- **Live queue control**: see "Now Serving #X", tap "Call Next" to advance the queue, or "Reset"
- Reject an appointment
- **Schedule & Leave Management**:
  - Set working hours and a recurring lunch break
  - Set total slots per day and what % is reserved for emergencies
  - Mark specific leave days (blocks all bookings that day)
  - Block ad-hoc time ranges (e.g. a meeting from 11:00–11:30)

### Emergency / priority slots
- A configurable percentage of each doctor's daily slots (default 20%) is reserved for
  urgent walk-in cases
- Emergency slots can **only** be booked for the current day — patients can't reserve them
  in advance
- Regular and emergency slots are tracked and capped separately

## Setup

### 1. Create the PostgreSQL database (once)

In psql (or pgAdmin's query tool):

```sql
CREATE DATABASE hospital;
```

### 2. Add your connection settings

Copy `.env.example` to `.env` and fill in your PostgreSQL details
(host, port - usually 5432, user, password, database name) and the `ADMIN_EMAIL` / `ADMIN_PASSWORD`
for your first administrator. Keep `.env` private.

### 3. Run

```bash
npm install
npm start
```

On first start the app creates all its tables automatically: `patients`, `doctors`, `admins`,
`hospitals`, `appointments`, `doctor_schedules`, `doctor_leave`, `doctor_blocks` and `queue`.

**Upgrading from an older version that had one `users` table?** Take a backup first
(`pg_dump -U postgres hospital > backup.sql`). On the first start the accounts are copied from `users`
into `patients`, `doctors` and `admins` in a single all-or-nothing step, and the old table is kept as
`users_legacy` (drop it yourself once everything looks right). If you have old
`users.json`, `appointments.json`, `schedules.json` or `queue.json` files next to
`server.js`, their contents are copied into PostgreSQL once (only into empty tables).
The old files are left untouched and are no longer used afterwards.

Then open **http://localhost:3000** in your browser.

> Note: login sessions are kept in memory, so restarting the server logs everyone out
> (accounts, schedules, and appointments are still saved to disk).

## Try it out

1. Log in with the admin email and password from your `.env`.
2. Admin -> **Doctors**: add a doctor (hospital, specialization, timings). Copy the invitation link shown
   (or let the email go out if SMTP is set up) and open it in another browser window to set the doctor's password.
3. Log out, sign up as a **Patient** from the home page, choose a hospital and doctor, and book (demo payment).
4. Log in as the doctor to see the appointment, call the queue, reject it, or manage the schedule.

## Project structure

```
hospital-appointment-system/
├── package.json
├── server.js            # Express server: auth, appointments, schedules, queue (API routes)
├── mailer.js             # sends doctor invitation emails (optional SMTP)
├── db.js                 # PostgreSQL connection, tables and all database queries
├── .env                  # your database settings (you create this; keep private)
└── public/
    └── index.html         # frontend: home, login, patient / doctor / admin dashboards
```

## API endpoints

| Method | Endpoint                                | Who       | Description                                   |
|--------|-----------------------------------------|-----------|-----------------------------------------------|
| POST   | /api/auth/signup                        | Anyone    | Patient sign-up (doctors join by invitation)  |
| GET    | /api/invitations/:token                 | Anyone    | Details of a doctor invitation                |
| POST   | /api/invitations/:token/accept          | Anyone    | Doctor sets a password and activates account  |
| POST   | /api/hospitals                          | Admin     | Add a hospital                                |
| GET    | /api/admin/doctors                      | Admin     | All doctors with their status                 |
| POST   | /api/admin/doctors                      | Admin     | Create doctor profile + send invitation       |
| POST   | /api/admin/doctors/:id/resend-invite    | Admin     | New invitation link                           |
| PATCH  | /api/admin/doctors/:id/experience       | Admin     | Set a doctor's work experience (years)        |
| DELETE | /api/admin/doctors/:id/invite           | Admin     | Withdraw an unused invitation                 |
| PATCH  | /api/admin/users/:id/status             | Admin     | Suspend / reactivate a patient or doctor      |
| GET    | /api/admin/patients                     | Admin     | All patients                                  |
| GET    | /api/admin/appointments                 | Admin     | All appointments (filters: date, hospital, status) |
| GET    | /api/doctor/patients                    | Doctor    | Patients who booked with this doctor (limited)|
| POST   | /api/auth/login                         | Anyone    | Log in, returns a session token               |
| GET    | /api/auth/me                            | Logged in | Get current user profile                      |
| POST   | /api/auth/logout                        | Logged in | Invalidate the session token                  |
| GET    | /api/hospitals                          | Anyone    | List hospitals with doctor counts             |
| GET    | /api/doctors?hospitalId=                | Anyone    | List doctors (of one hospital if given)       |
| GET    | /api/checklist?specialty=               | Anyone    | Pre-appointment checklist for a specialty     |
| GET    | /api/schedule/:doctorId                 | Anyone    | Doctor's hours, lunch, leave days, blocks     |
| PUT    | /api/schedule                           | Doctor    | Update hours, lunch, slots/day, emergency %   |
| POST   | /api/schedule/leave                     | Doctor    | Add a leave day                               |
| DELETE | /api/schedule/leave/:date               | Doctor    | Remove a leave day                            |
| POST   | /api/schedule/block                     | Doctor    | Block an ad-hoc time range                    |
| DELETE | /api/schedule/block/:id                 | Doctor    | Remove a blocked time range                   |
| GET    | /api/availability?doctorId=&date=       | Anyone    | Sessions (time windows) and places remaining for a date |
| GET    | /api/queue?doctorId=&date=              | Anyone    | Current "now serving" token + total issued    |
| PATCH  | /api/queue/next                         | Doctor    | Advance the queue by one token                |
| PATCH  | /api/queue/reset                        | Doctor    | Reset the queue to #0                         |
| POST   | /api/appointments                       | Patient   | Book an appointment (normal or emergency)     |
| GET    | /api/appointments/mine                  | Patient   | List own appointments                         |
| PATCH  | /api/appointments/:id/cancel            | Patient   | Cancel own appointment                        |
| GET    | /api/appointments/doctor?range=today\|7days | Doctor | List appointments booked with the doctor  |
| GET    | /api/appointments/doctor/history        | Doctor    | Past patients already seen (newest first)     |
| PATCH  | /api/appointments/:id/reject            | Doctor    | Reject an appointment                         |

Requests to protected routes need an `Authorization: Bearer <token>` header (the frontend
handles this automatically once logged in).

## Extending it

- Use JWTs or a proper session store so logins survive a server restart
- Send real email/SMS calendar invites and queue notifications
- Let doctors define fixed time-slot grids instead of open time entry
