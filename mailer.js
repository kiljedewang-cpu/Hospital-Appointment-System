// Sends the doctor invitation email.
// Email only works if SMTP settings are present in .env (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM).
// If they are missing (or nodemailer isn't installed) the app still works: the admin is shown the
// invitation link on screen and can send it to the doctor manually.

// nodemailer is loaded with import() so this works whether the installed version is a
// CommonJS or an ES-module package. It is only loaded when an email is actually sent.
let nodemailerPromise = null;
function loadNodemailer() {
  if (!nodemailerPromise) {
    nodemailerPromise = import('nodemailer')
      .then((m) => (m.default && m.default.createTransport ? m.default : m))
      .catch(() => null);
  }
  return nodemailerPromise;
}

let transporter = null;
function getTransporter(nodemailer) {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined
    });
  }
  return transporter;
}

// Returns { sent: true } or { sent: false, reason: '...' } - never throws
async function sendDoctorInvitation({ to, name, hospitalName, link }) {
  if (!process.env.SMTP_HOST) {
    return { sent: false, reason: 'Email is not set up on this server (SMTP settings missing), so no email was sent.' };
  }
  const nodemailer = await loadNodemailer();
  if (!nodemailer || typeof nodemailer.createTransport !== 'function') {
    return { sent: false, reason: 'The nodemailer package could not be loaded, so no email was sent. Try running "npm install".' };
  }
  try {
    await getTransporter(nodemailer).sendMail({
      from: process.env.MAIL_FROM || process.env.SMTP_USER,
      to,
      subject: `You have been invited to join ${hospitalName || 'our hospital'} on Hospital Appointments`,
      text:
`Hello ${name},

${hospitalName || 'The hospital'} has created a doctor profile for you on Hospital Appointments.

To activate your account, open the link below and choose a password:
${link}

This link expires in 7 days. If you were not expecting this invitation, you can ignore this email.`
    });
    return { sent: true };
  } catch (err) {
    console.error('Could not send invitation email:', err.message);
    return { sent: false, reason: `The email could not be sent (${err.message}).` };
  }
}

module.exports = { sendDoctorInvitation };
