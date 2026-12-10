// Handles account creation and login for both reps and office staff.
// Mount with: app.use('/api/auth', authRouter)

import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { JwtPayload } from '../auth/auth.types';
import { sendEmail, emailLogoHeader, emailLoginButton, emailHelpButton, notifyAdmin } from '../email';
import { requireAuth, requireRole } from '../auth/auth.guard';
import { verifyTurnstile } from '../turnstile';

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const TRUSTED_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const prisma = new PrismaClient();
const router = Router();

function signToken(payload: JwtPayload): string {
  return jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: '30d' });
}

// Security notice sent to an account whenever its password changes —
// whether through the logged-in "change password" flow or a forgot-
// password reset link — so the real owner has a paper trail to notice if
// it wasn't them. Never blocks the request it's called from.
function sendPasswordChangedEmail(to: string) {
  sendEmail({
    to,
    subject: 'Your Arrowhead Access password was changed',
    html: `${emailLogoHeader()}<p>This is a confirmation that your Arrowhead Access password was just changed.</p><p>If this was you, no action is needed. If you didn't make this change, contact us right away at <a href="mailto:support@arrowheadaccess.com">support@arrowheadaccess.com</a> so we can secure your account.</p>`,
  }).catch(() => {});
}

router.post('/rep/signup', async (req, res) => {
  try {
    const { password, name, companyName, turnstileToken, twoFactorEnabled } = req.body;
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!email || !password || !name || !companyName) {
      return res.status(400).json({ error: 'email, password, name, and companyName are required' });
    }

    if (!(await verifyTurnstile(turnstileToken, req.ip))) {
      return res.status(400).json({ error: 'Verification failed. Please try again.' });
    }

    const existing = await prisma.rep.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const domain = email.split('@')[1]?.toLowerCase();
    const knownDomain = domain
      ? await prisma.knownManufacturerDomain.findUnique({ where: { domain } })
      : null;

    const passwordHash = await bcrypt.hash(password, 10);

    const FOUNDING_REP_LIMIT = 30;
    const foundingCount = await prisma.rep.count({ where: { isFoundingRep: true } });
    const isFoundingRep = foundingCount < FOUNDING_REP_LIMIT;

    const rep = await prisma.rep.create({
      data: {
        email,
        passwordHash,
        name,
        companyName,
        verificationStatus: knownDomain ? 'VERIFIED' : 'UNVERIFIED',
        verificationMethod: knownDomain ? 'DOMAIN_MATCH' : undefined,
        isFoundingRep,
        twoFactorEnabled: !!twoFactorEnabled,
      },
    });

    const token = signToken({
      sub: rep.id,
      role: 'rep',
      organizationId: rep.organizationId ?? '',
      verified: rep.verificationStatus === 'VERIFIED',
    });

    // Claim any visit transfers that were offered to this email before they
    // had an account — they'll now show up under Incoming transfers.
    const claimedTransfers = await prisma.bookingTransfer.updateMany({
      where: { toRepEmail: { equals: email, mode: 'insensitive' }, toRepId: null, status: 'PENDING' },
      data: { toRepId: rep.id },
    });

    // Same idea for teammate invites sent to this email before they signed up.
    const claimedTeammateInvites = await prisma.teammateInvite.updateMany({
      where: { toRepEmail: { equals: email, mode: 'insensitive' }, toRepId: null, status: 'PENDING' },
      data: { toRepId: rep.id },
    });

    // Same idea again for visits an office manually scheduled for this
    // email before they had an account (see POST /bookings/office-schedule-
    // invite) — each one becomes a real CONFIRMED slot + booking now that
    // there's a rep to attach it to.
    const pendingSchedules = await prisma.pendingOfficeSchedule.findMany({
      where: { repEmail: { equals: email, mode: 'insensitive' } },
    });
    for (const pending of pendingSchedules) {
      await prisma.$transaction(async (tx) => {
        const slot = await tx.slot.create({
          data: {
            locationId: pending.locationId,
            startTime: pending.startTime,
            endTime: pending.endTime,
            eventType: pending.eventType,
            status: 'CONFIRMED',
            createdByStaffId: pending.createdByStaffId,
          },
        });
        await tx.booking.create({
          data: { slotId: slot.id, repId: rep.id, topic: pending.topic, status: 'CONFIRMED', decidedAt: new Date() },
        });
        await tx.pendingOfficeSchedule.delete({ where: { id: pending.id } });
      });
    }

    sendEmail({
      to: rep.email,
      subject: 'Welcome to Arrowhead Access',
      html: `${emailLogoHeader()}<p>Hi ${rep.name},</p><p>Your Arrowhead Access rep account is set up. You can now complete your profile, browse open visit slots, and start booking with offices on the platform.</p>${claimedTransfers.count ? `<p>You also have ${claimedTransfers.count} pending visit transfer${claimedTransfers.count > 1 ? 's' : ''} waiting for you under Transfers.</p>` : ''}${claimedTeammateInvites.count ? `<p>You also have ${claimedTeammateInvites.count} teammate invite${claimedTeammateInvites.count > 1 ? 's' : ''} waiting for you under Transfers → My Team → Invites.</p>` : ''}${pendingSchedules.length ? `<p>You also have ${pendingSchedules.length} visit${pendingSchedules.length > 1 ? 's' : ''} an office already scheduled with you, now confirmed under Your Bookings.</p>` : ''}${rep.twoFactorEnabled ? `<p>🔒 You turned on email login codes — from now on we'll send a 6-digit code to this address each time you log in from a new device. You can turn this off anytime in Account Settings.</p>` : ''}${emailLoginButton()}`,
    }).catch(() => {});

    notifyAdmin(
      'New rep signup — Arrowhead Access',
      `<p>A new sales rep just signed up.</p><p><strong>${rep.name}</strong> (${rep.companyName})<br>${rep.email}<br>${knownDomain ? 'Verified via known company domain' : 'Unverified — manual review may be needed'}</p>`
    );

    res.status(201).json({
      token,
      rep: { id: rep.id, name: rep.name, email: rep.email, verificationStatus: rep.verificationStatus },
    });
  } catch (err: any) {
    // The pre-check above can't catch two signups for the same email
    // landing at the same instant — the database's own unique constraint
    // on email (Prisma error P2002) is the real backstop for that race.
    if (err?.code === 'P2002') {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error during signup' });
  }
});

router.post('/rep/login', async (req, res) => {
  try {
    const { password, trustedDeviceToken } = req.body;
    const email = String(req.body.email || '').trim();
    // Case-insensitive lookup — mobile keyboards (iPad in particular) can
    // auto-capitalize the first letter of an email field, which would
    // otherwise fail an exact-match lookup even with the right password.
    const rep = await prisma.rep.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    if (!rep || !(await bcrypt.compare(password, rep.passwordHash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Email login codes are opt-in (turned on in Profile Settings), so most
    // reps log straight in exactly as before.
    if (rep.twoFactorEnabled) {
      let deviceTrusted = false;
      if (trustedDeviceToken) {
        const devices = await prisma.trustedDevice.findMany({
          where: { repId: rep.id, expiresAt: { gt: new Date() } },
        });
        for (const device of devices) {
          if (await bcrypt.compare(trustedDeviceToken, device.tokenHash)) {
            deviceTrusted = true;
            break;
          }
        }
      }

      if (!deviceTrusted) {
        // Only the latest code should ever be guessable.
        await prisma.repLoginOtp.deleteMany({ where: { repId: rep.id } });
        const code = String(crypto.randomInt(100000, 1000000));
        const codeHash = await bcrypt.hash(code, 10);
        await prisma.repLoginOtp.create({
          data: { repId: rep.id, codeHash, expiresAt: new Date(Date.now() + OTP_TTL_MS) },
        });
        sendEmail({
          to: rep.email,
          subject: `Your Arrowhead Access login code: ${code}`,
          html: `${emailLogoHeader()}<p>Your login code is:</p><p style="font-size:28px;font-weight:700;letter-spacing:4px;">${code}</p><p>It expires in 10 minutes. If you didn't just try to log in, you can ignore this email.</p>`,
        }).catch(() => {});

        return res.json({ requiresOtp: true, repId: rep.id });
      }
    }

    const token = signToken({
      sub: rep.id,
      role: 'rep',
      organizationId: rep.organizationId ?? '',
      verified: rep.verificationStatus === 'VERIFIED',
    });

    await prisma.rep.update({ where: { id: rep.id }, data: { lastLoginAt: new Date(), inactivityReminderSent: false } });

    res.json({
      token,
      rep: { id: rep.id, name: rep.name, email: rep.email, verificationStatus: rep.verificationStatus },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error during login' });
  }
});

router.post('/rep/verify-otp', async (req, res) => {
  try {
    const { repId, code, rememberDevice } = req.body;
    if (!repId || !code) {
      return res.status(400).json({ error: 'repId and code are required' });
    }

    const rep = await prisma.rep.findUnique({ where: { id: repId } });
    if (!rep) {
      return res.status(401).json({ error: 'Incorrect code' });
    }

    const otp = await prisma.repLoginOtp.findFirst({
      where: { repId },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp || otp.expiresAt < new Date()) {
      return res.status(401).json({ error: 'That code has expired. Please log in again to get a new one.' });
    }
    if (otp.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({ error: 'Too many incorrect attempts. Please log in again to get a new code.' });
    }

    const valid = await bcrypt.compare(String(code).trim(), otp.codeHash);
    if (!valid) {
      await prisma.repLoginOtp.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
      return res.status(401).json({ error: 'Incorrect code' });
    }

    await prisma.repLoginOtp.delete({ where: { id: otp.id } });

    let trustedDeviceToken: string | undefined;
    if (rememberDevice) {
      trustedDeviceToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = await bcrypt.hash(trustedDeviceToken, 10);
      await prisma.trustedDevice.create({
        data: { repId: rep.id, tokenHash, expiresAt: new Date(Date.now() + TRUSTED_DEVICE_TTL_MS) },
      });
    }

    const token = signToken({
      sub: rep.id,
      role: 'rep',
      organizationId: rep.organizationId ?? '',
      verified: rep.verificationStatus === 'VERIFIED',
    });

    await prisma.rep.update({ where: { id: rep.id }, data: { lastLoginAt: new Date(), inactivityReminderSent: false } });

    res.json({
      token,
      rep: { id: rep.id, name: rep.name, email: rep.email, verificationStatus: rep.verificationStatus },
      trustedDeviceToken,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error verifying code' });
  }
});

// Staff accounts predate the organizationId column, so it may be unset —
// resolve it from their current location the first time it's needed and
// persist it so future lookups are a plain field read.
async function resolveStaffOrgId(staff: { id: string; organizationId: string | null; locationId: string }): Promise<string | null> {
  if (staff.organizationId) return staff.organizationId;
  const location = await prisma.location.findUnique({ where: { id: staff.locationId } });
  if (!location) return null;
  await prisma.staffUser.update({ where: { id: staff.id }, data: { organizationId: location.organizationId } });
  return location.organizationId;
}

router.post('/staff/login', async (req, res) => {
  try {
    const { password, trustedDeviceToken } = req.body;
    const email = String(req.body.email || '').trim();
    const staff = await prisma.staffUser.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    if (!staff || !(await bcrypt.compare(password, staff.passwordHash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Same opt-in email login codes as reps, mirrored for office accounts.
    if (staff.twoFactorEnabled) {
      let deviceTrusted = false;
      if (trustedDeviceToken) {
        const devices = await prisma.staffTrustedDevice.findMany({
          where: { staffId: staff.id, expiresAt: { gt: new Date() } },
        });
        for (const device of devices) {
          if (await bcrypt.compare(trustedDeviceToken, device.tokenHash)) {
            deviceTrusted = true;
            break;
          }
        }
      }

      if (!deviceTrusted) {
        await prisma.staffLoginOtp.deleteMany({ where: { staffId: staff.id } });
        const code = String(crypto.randomInt(100000, 1000000));
        const codeHash = await bcrypt.hash(code, 10);
        await prisma.staffLoginOtp.create({
          data: { staffId: staff.id, codeHash, expiresAt: new Date(Date.now() + OTP_TTL_MS) },
        });
        sendEmail({
          to: staff.email,
          subject: `Your Arrowhead Access login code: ${code}`,
          html: `${emailLogoHeader()}<p>Your login code is:</p><p style="font-size:28px;font-weight:700;letter-spacing:4px;">${code}</p><p>It expires in 10 minutes. If you didn't just try to log in, you can ignore this email.</p>`,
        }).catch(() => {});

        return res.json({ requiresOtp: true, staffId: staff.id });
      }
    }

    const organizationId = await resolveStaffOrgId(staff);

    const token = signToken({
      sub: staff.id,
      role: staff.role === 'ADMIN' ? 'office_admin' : 'office_staff',
      organizationId: organizationId ?? '',
      locationId: staff.locationId,
    });

    await prisma.staffUser.update({ where: { id: staff.id }, data: { lastLoginAt: new Date(), inactivityReminderSent: false } });

    res.json({ token, staff: { id: staff.id, email: staff.email, role: staff.role, locationId: staff.locationId } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error during login' });
  }
});

router.post('/staff/verify-otp', async (req, res) => {
  try {
    const { staffId, code, rememberDevice } = req.body;
    if (!staffId || !code) {
      return res.status(400).json({ error: 'staffId and code are required' });
    }

    const staff = await prisma.staffUser.findUnique({ where: { id: staffId } });
    if (!staff) {
      return res.status(401).json({ error: 'Incorrect code' });
    }

    const otp = await prisma.staffLoginOtp.findFirst({
      where: { staffId },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp || otp.expiresAt < new Date()) {
      return res.status(401).json({ error: 'That code has expired. Please log in again to get a new one.' });
    }
    if (otp.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({ error: 'Too many incorrect attempts. Please log in again to get a new code.' });
    }

    const valid = await bcrypt.compare(String(code).trim(), otp.codeHash);
    if (!valid) {
      await prisma.staffLoginOtp.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
      return res.status(401).json({ error: 'Incorrect code' });
    }

    await prisma.staffLoginOtp.delete({ where: { id: otp.id } });

    let trustedDeviceToken: string | undefined;
    if (rememberDevice) {
      trustedDeviceToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = await bcrypt.hash(trustedDeviceToken, 10);
      await prisma.staffTrustedDevice.create({
        data: { staffId: staff.id, tokenHash, expiresAt: new Date(Date.now() + TRUSTED_DEVICE_TTL_MS) },
      });
    }

    const organizationId = await resolveStaffOrgId(staff);

    const token = signToken({
      sub: staff.id,
      role: staff.role === 'ADMIN' ? 'office_admin' : 'office_staff',
      organizationId: organizationId ?? '',
      locationId: staff.locationId,
    });

    await prisma.staffUser.update({ where: { id: staff.id }, data: { lastLoginAt: new Date(), inactivityReminderSent: false } });

    res.json({
      token,
      staff: { id: staff.id, email: staff.email, role: staff.role, locationId: staff.locationId },
      trustedDeviceToken,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error verifying code' });
  }
});

// --- Whoever this token belongs to, rep or staff — just echoes the JWT's
// own claims (sub, role, organizationId, locationId, verified). No DB call
// needed since the token already carries everything; used by the frontend
// on page load to figure out who's logged in before fetching a full profile.
router.get('/me', requireAuth, (req, res) => {
  res.json(req.user);
});

// --- Office staff: switch which of their org's locations this login is
// currently scoped to. Updates the StaffUser row in place (so every other
// route that reads staff.locationId picks it up automatically) and issues
// a fresh token carrying the new locationId.
router.post('/switch-location', requireAuth, requireRole('office_admin', 'office_staff'), async (req, res) => {
  try {
    const staff = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!staff) return res.status(404).json({ error: 'Staff not found' });

    const organizationId = await resolveStaffOrgId(staff);
    if (!organizationId) return res.status(500).json({ error: 'Could not resolve your organization' });

    const targetLocationId = String(req.body.locationId || '');
    const target = await prisma.location.findUnique({ where: { id: targetLocationId } });
    if (!target || target.organizationId !== organizationId) {
      return res.status(403).json({ error: 'That location is not part of your organization' });
    }

    const updated = await prisma.staffUser.update({
      where: { id: staff.id },
      data: { locationId: targetLocationId, organizationId },
    });

    const token = signToken({
      sub: updated.id,
      role: updated.role === 'ADMIN' ? 'office_admin' : 'office_staff',
      organizationId,
      locationId: updated.locationId,
    });

    res.json({ token, staff: { id: updated.id, email: updated.email, role: updated.role, locationId: updated.locationId } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not switch location' });
  }
});

router.post('/office/signup', async (req, res) => {
  try {
    const { officeName, locationName, address, timezone, password, turnstileToken, twoFactorEnabled } = req.body;
    const email = String(req.body.email || '').trim().toLowerCase();
    const name = String(req.body.name || '').trim();
    if (!name || !officeName || !locationName || !address || !email || !password) {
      return res.status(400).json({ error: 'name, officeName, locationName, address, email, and password are required' });
    }

    if (!(await verifyTurnstile(turnstileToken, req.ip))) {
      return res.status(400).json({ error: 'Verification failed. Please try again.' });
    }

    const existing = await prisma.staffUser.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const result = await prisma.$transaction(async (tx) => {
      const org = await tx.organization.create({
        data: { name: officeName, type: 'OFFICE', billingEmail: email },
      });
      const location = await tx.location.create({
        data: {
          organizationId: org.id,
          name: locationName,
          address,
          timezone: timezone || 'America/New_York',
        },
      });
      const staff = await tx.staffUser.create({
        data: { email, name, passwordHash, role: 'ADMIN', locationId: location.id, organizationId: org.id, twoFactorEnabled: !!twoFactorEnabled },
      });
      return { org, location, staff };
    });

    // Notify any reps who asked to hear when this office joined — matched
    // loosely (case-insensitive, either name containing the other) since
    // the rep's search term won't always exactly match the office's
    // official location name.
    const newNameLower = result.location.name.toLowerCase();
    const pendingInterest = await prisma.officeInterestRequest.findMany({
      where: { notified: false },
      include: { rep: true },
    });
    const matches = pendingInterest.filter(r => {
      const searched = r.officeName.toLowerCase();
      return newNameLower.includes(searched) || searched.includes(newNameLower);
    });
    if (matches.length) {
      await prisma.officeInterestRequest.updateMany({
        where: { id: { in: matches.map(m => m.id) } },
        data: { notified: true },
      });
      matches.forEach(m => {
        sendEmail({
          to: m.rep.email,
          subject: `${result.location.name} just joined Arrowhead Access`,
          html: `${emailLogoHeader()}<p>Good news — <strong>${result.location.name}</strong>, the office you asked to be notified about, just joined Arrowhead Access. You can now find them and book a visit.</p>${emailLoginButton()}`,
        }).catch(() => {});
      });
    }

    // Every other rep also hears about it — just with generic copy instead
    // of "the office you asked about", since they didn't specifically ask.
    const matchedRepIds = new Set(matches.map(m => m.rep.id));
    const otherReps = await prisma.rep.findMany({
      where: { id: { notIn: [...matchedRepIds] } },
      select: { email: true },
    });
    otherReps.forEach(rep => {
      sendEmail({
        to: rep.email,
        subject: `${result.location.name} just joined Arrowhead Access`,
        html: `${emailLogoHeader()}<p><strong>${result.location.name}</strong> just joined Arrowhead Access. Log in to check out their open slots and book a visit.</p>${emailLoginButton()}`,
      }).catch(() => {});
    });

    const token = signToken({
      sub: result.staff.id,
      role: 'office_admin',
      organizationId: result.org.id,
      locationId: result.location.id,
    });

    sendEmail({
      to: result.staff.email,
      subject: 'Welcome to Arrowhead Access',
      html: `${emailLogoHeader()}<p>Hi,</p><p>Your Arrowhead Access office account for <strong>${result.location.name}</strong> is set up. You can now post open slots, review visit requests, and manage your office's availability for sales reps.</p>${result.staff.twoFactorEnabled ? `<p>🔒 You turned on email login codes — from now on we'll send a 6-digit code to this address each time you log in from a new device. You can turn this off anytime in Account Settings.</p>` : ''}${emailLoginButton()}`,
    }).catch(() => {});

    notifyAdmin(
      'New office signup — Arrowhead Access',
      `<p>A new office just signed up.</p><p><strong>${result.location.name}</strong> (${officeName})<br>${result.location.address}<br>${result.staff.email}</p>`
    );

    res.status(201).json({
      token,
      staff: {
        id: result.staff.id,
        email: result.staff.email,
        name: result.staff.name,
        role: result.staff.role,
        locationId: result.location.id,
      },
    });
  } catch (err: any) {
    // Same race-condition backstop as rep signup above.
    if (err?.code === 'P2002') {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error during office signup' });
  }
});

// --- Office admin: staff logins for their own location --------------------
// Lets an office share real access with a colleague — their own login, own
// password — instead of everyone using one shared account (which is also
// why office-sent messages have a free-text sender name: this is the actual
// fix for that).
router.get('/staff', requireAuth, requireRole('office_admin', 'office_staff'), async (req, res) => {
  try {
    const me = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!me) return res.status(404).json({ error: 'Staff not found' });

    const staff = await prisma.staffUser.findMany({
      where: { locationId: me.locationId },
      select: { id: true, email: true, name: true, role: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    res.json(staff);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not fetch staff' });
  }
});

// Only an admin can invite — a regular staff login shouldn't be able to
// grant more logins on its own. The invitee always joins as STAFF; making
// someone an admin is a bigger decision than a one-line invite form.
router.post('/staff/invite', requireAuth, requireRole('office_admin'), async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address' });
    }

    const inviter = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!inviter) return res.status(404).json({ error: 'Staff not found' });

    const existing = await prisma.staffUser.findUnique({ where: { email } });
    if (existing) return res.status(409).json({ error: 'Someone with this email already has a login' });

    const location = await prisma.location.findUnique({ where: { id: inviter.locationId } });
    if (!location) return res.status(404).json({ error: 'Location not found' });
    const organizationId = await resolveStaffOrgId(inviter);

    // A random, never-shared placeholder — the passwordHash column can't be
    // null, and this is unusable to log in with until accept-invite below
    // overwrites it with whatever the invitee actually chooses.
    const placeholderHash = await bcrypt.hash(crypto.randomUUID(), 10);
    const staff = await prisma.staffUser.create({
      data: {
        email,
        passwordHash: placeholderHash,
        role: 'STAFF',
        organizationId,
        locationId: inviter.locationId,
      },
    });

    const inviteToken = jwt.sign({ sub: staff.id, type: 'staff_invite' }, process.env.JWT_SECRET!, { expiresIn: '7d' });
    const inviteUrl = `${process.env.APP_URL}/app.html?staffInvite=1&token=${inviteToken}`;
    sendEmail({
      to: email,
      subject: `You've been added to ${location.name} on Arrowhead Access`,
      html: `${emailLogoHeader()}<p>Hi,</p><p><strong>${location.name}</strong> added you as a staff login on Arrowhead Access, so you can post open slots, review visit requests, and message reps with your own account — no more sharing one login.</p><p><a href="${inviteUrl}">Set your password</a> to finish setting up — this link expires in 7 days.</p>`,
    }).catch(() => {});

    res.status(201).json({ id: staff.id, email: staff.email });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not invite this staff member' });
  }
});

// Public — the invitee isn't logged in yet. Verifies the token, sets their
// password, and logs them straight in (same token shape as a normal login).
router.post('/staff/accept-invite', async (req, res) => {
  try {
    const { token, password } = req.body;
    const name = String(req.body.name || '').trim();
    if (!token || !password || !name) return res.status(400).json({ error: 'name, token, and password are required' });
    if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

    let payload: { sub: string; type: string };
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET!) as typeof payload;
    } catch {
      return res.status(400).json({ error: 'This invite link is invalid or has expired' });
    }
    if (payload.type !== 'staff_invite') return res.status(400).json({ error: 'Invalid invite link' });

    const passwordHash = await bcrypt.hash(password, 10);
    const staff = await prisma.staffUser.update({ where: { id: payload.sub }, data: { name, passwordHash } });
    const organizationId = await resolveStaffOrgId(staff);

    const loginToken = signToken({
      sub: staff.id,
      role: staff.role === 'ADMIN' ? 'office_admin' : 'office_staff',
      organizationId: organizationId ?? '',
      locationId: staff.locationId,
    });
    res.json({ token: loginToken });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not complete setup' });
  }
});

// Admin-only, and never yourself — removing your own only login this way
// would lock the office out with no path back in.
router.delete('/staff/:id', requireAuth, requireRole('office_admin'), async (req, res) => {
  try {
    const me = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!me) return res.status(404).json({ error: 'Staff not found' });
    if (req.params.id === me.id) return res.status(400).json({ error: "You can't remove your own access this way" });

    const target = await prisma.staffUser.findUnique({ where: { id: req.params.id } });
    if (!target || target.locationId !== me.locationId) return res.status(404).json({ error: 'Staff member not found' });

    await prisma.staffUser.delete({ where: { id: target.id } });
    res.json({ message: 'Removed' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not remove this staff member' });
  }
});

// --- Forgot / reset password (both rep and office accounts) --------------
// Uses a short-lived signed JWT as the reset token instead of a DB-backed
// table — reuses the same JWT_SECRET already configured for login.
router.post('/forgot-password', async (req, res) => {
  try {
    const { role } = req.body; // role: 'rep' | 'office'
    const email = String(req.body.email || '').trim();
    if (!email || !role) {
      return res.status(400).json({ error: 'email and role are required' });
    }

    const account = role === 'rep'
      ? await prisma.rep.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } })
      : await prisma.staffUser.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });

    // Respond identically whether or not the account exists, so this
    // endpoint can't be used to discover which emails are registered.
    if (account) {
      const resetToken = jwt.sign(
        { sub: account.id, role, type: 'password_reset' },
        process.env.JWT_SECRET!,
        { expiresIn: '30m' }
      );
      const resetUrl = `${process.env.APP_URL}/app.html?resetToken=${resetToken}`;
      await sendEmail({
        to: email,
        subject: 'Reset your Arrowhead Access password',
        html: `${emailLogoHeader()}<p>Someone requested a password reset for this account. Click below to choose a new password — this link expires in 30 minutes.</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>If you didn't request this, you can ignore this email.</p>`,
      });
    }

    res.json({ message: 'If that email is registered, a reset link has been sent.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error' });
  }
});

router.post('/reset-password', async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) {
      return res.status(400).json({ error: 'token and newPassword are required' });
    }

    let payload: { sub: string; role: string; type: string };
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET!) as typeof payload;
    } catch {
      return res.status(400).json({ error: 'Reset link is invalid or has expired' });
    }
    if (payload.type !== 'password_reset') {
      return res.status(400).json({ error: 'Invalid reset token' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    let accountEmail: string;
    if (payload.role === 'rep') {
      const rep = await prisma.rep.update({ where: { id: payload.sub }, data: { passwordHash } });
      accountEmail = rep.email;
    } else {
      const staff = await prisma.staffUser.update({ where: { id: payload.sub }, data: { passwordHash } });
      accountEmail = staff.email;
    }
    sendPasswordChangedEmail(accountEmail);

    res.json({ message: 'Password updated successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error' });
  }
});

// --- Change password (logged-in rep or office staff) ---------------------
router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'currentPassword and newPassword are required' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    const isRep = req.user!.role === 'rep';
    const account = isRep
      ? await prisma.rep.findUnique({ where: { id: req.user!.sub } })
      : await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });

    if (!account || !(await bcrypt.compare(currentPassword, account.passwordHash))) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    if (isRep) {
      await prisma.rep.update({ where: { id: req.user!.sub }, data: { passwordHash } });
    } else {
      await prisma.staffUser.update({ where: { id: req.user!.sub }, data: { passwordHash } });
    }
    sendPasswordChangedEmail(account.email);

    res.json({ message: 'Password updated successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error' });
  }
});

const INACTIVITY_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

// --- Daily check: nudge any rep or office login that's gone quiet for a --
// week-plus, called by a scheduled trigger. Not behind requireAuth — same
// shared cron secret as the other check-* routes. "Inactive" means no
// login since the cutoff (falling back to account creation for one that's
// never logged back in at all) — inactivityReminderSent keeps this to one
// nudge per stretch of inactivity, reset the moment they log back in.
router.post('/check-inactivity-reminders', async (req, res) => {
  if (req.headers['x-cron-secret'] !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const cutoff = new Date(Date.now() - INACTIVITY_THRESHOLD_MS);
    const staleSince = { OR: [{ lastLoginAt: { lt: cutoff } }, { lastLoginAt: null, createdAt: { lt: cutoff } }] };

    const inactiveReps = await prisma.rep.findMany({
      where: { inactivityReminderSent: false, ...staleSince },
    });
    for (const rep of inactiveReps) {
      sendEmail({
        to: rep.email,
        subject: `It's been a while — new offices are waiting on Arrowhead Access`,
        html: `${emailLogoHeader()}<p>Hi ${rep.name.split(' ')[0]},</p><p>You haven't logged in for over a week. Offices are posting new open slots all the time — log back in to see what's available and keep your schedule full.</p>${emailLoginButton()}`,
      }).catch(() => {});
    }
    if (inactiveReps.length) {
      await prisma.rep.updateMany({ where: { id: { in: inactiveReps.map(r => r.id) } }, data: { inactivityReminderSent: true } });
    }

    const inactiveStaff = await prisma.staffUser.findMany({
      where: { inactivityReminderSent: false, ...staleSince },
    });
    for (const staff of inactiveStaff) {
      sendEmail({
        to: staff.email,
        subject: `It's been a while — keep your Arrowhead Access calendar current`,
        html: `${emailLogoHeader()}<p>Hi,</p><p>You haven't logged in for over a week. Log back in to review any pending requests and keep your calendar up to date, so reps can find time that actually works.</p>${emailLoginButton()}`,
      }).catch(() => {});
    }
    if (inactiveStaff.length) {
      await prisma.staffUser.updateMany({ where: { id: { in: inactiveStaff.map(s => s.id) } }, data: { inactivityReminderSent: true } });
    }

    res.json({ repRemindersSent: inactiveReps.length, officeRemindersSent: inactiveStaff.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not check inactivity reminders' });
  }
});

// --- Daily check: one-time "thank you for signing up" email, a week ------
// after signup, to every rep and every office location — regardless of
// activity, unlike the inactivity nudge above. Includes a direct link into
// the in-app support form in case they have questions or need a hand.
const THANK_YOU_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

router.post('/check-thank-you-reminders', async (req, res) => {
  if (req.headers['x-cron-secret'] !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const cutoff = new Date(Date.now() - THANK_YOU_DELAY_MS);

    const reps = await prisma.rep.findMany({
      where: { thankYouReminderSent: false, createdAt: { lte: cutoff } },
    });
    for (const rep of reps) {
      sendEmail({
        to: rep.email,
        subject: 'Thanks for joining Arrowhead Access!',
        html: `${emailLogoHeader()}<p>Hi ${rep.name.split(' ')[0]},</p><p>It's been a week since you joined Arrowhead Access — thank you for signing up! We hope you're finding it easy to browse open visit slots and connect with offices.</p><p>If you have any questions or need a hand with anything, we're happy to help — just reach out anytime.</p>${emailLoginButton()}${emailHelpButton()}`,
      }).catch(() => {});
    }
    if (reps.length) {
      await prisma.rep.updateMany({ where: { id: { in: reps.map(r => r.id) } }, data: { thankYouReminderSent: true } });
    }

    const locations = await prisma.location.findMany({
      where: { thankYouReminderSent: false, createdAt: { lte: cutoff } },
      include: { staff: true },
    });
    let officeRemindersSent = 0;
    for (const location of locations) {
      for (const staff of location.staff) {
        sendEmail({
          to: staff.email,
          subject: 'Thanks for joining Arrowhead Access!',
          html: `${emailLogoHeader()}<p>Hi there,</p><p>It's been a week since <strong>${location.name}</strong> joined Arrowhead Access — thank you for signing up! We hope posting open slots and connecting with reps has been easy so far.</p><p>If you have any questions or need a hand with anything, we're happy to help — just reach out anytime.</p>${emailLoginButton()}${emailHelpButton()}`,
        }).catch(() => {});
      }
      await prisma.location.update({ where: { id: location.id }, data: { thankYouReminderSent: true } });
      officeRemindersSent++;
    }

    res.json({ repRemindersSent: reps.length, officeRemindersSent });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not check thank-you reminders' });
  }
});

export default router;
