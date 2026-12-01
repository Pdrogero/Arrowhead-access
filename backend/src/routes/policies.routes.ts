// src/routes/policies.routes.ts
// Lets offices set their policies (max visits, confirmation deadline, closed days)
// and create recurring slot templates (e.g., "every Tuesday 1-3pm is open")
// Mount with: app.use('/api/policies', policiesRouter)

import { Router } from 'express';
import { PrismaClient, SlotStatus } from '@prisma/client';
import { requireAuth } from '../auth/auth.guard';
import { sendEmail, emailLogoHeader, emailLoginButton } from '../email';

const prisma = new PrismaClient();
const router = Router();

// Emails every rep who already has a relationship with this office (has
// booked a visit here before, or has it saved under their Favorites) that
// the office just changed its Visit Policies — mirrors the RxVantage-style
// "has updated their in-person visit policy" alert, so a rep doesn't show
// up to find the rules changed out from under them. Best-effort: a failure
// here never blocks the office's policy save.
async function notifyRepsOfPolicyChange(locationId: string) {
  try {
    const location = await prisma.location.findUnique({ where: { id: locationId } });
    if (!location) return;

    const reps = await prisma.rep.findMany({
      where: {
        OR: [
          { bookings: { some: { slot: { locationId } } } },
          { favoriteLocations: { some: { locationId } } },
        ],
      },
      select: { email: true },
    });
    if (!reps.length) return;

    const html = `${emailLogoHeader()}
      <p><strong>${location.name}</strong> has updated their in-person visit policy.</p>
      <p>Please take a moment to review the guidelines before visiting the office.</p>
      ${emailLoginButton('View in-person visit policy')}`;

    reps.forEach(rep => {
      sendEmail({ to: rep.email, subject: `${location.name} has updated their in-person visit policy`, html }).catch(() => {});
    });
  } catch (err) {
    console.error('Failed to notify reps of policy change:', err);
  }
}

// --- Get office policy --------------------------------------------------
router.get('/', requireAuth, async (req, res) => {
  try {
    const staff = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!staff) return res.status(404).json({ error: 'Staff not found' });

    const policy = await prisma.officePolicy.findUnique({
      where: { locationId: staff.locationId },
    });

    res.json(policy || {
      maxVisitsPerRepPerMonth: 4,
      maxVisitsPerCompanyPerMonth: 8,
      maxMealsPerTypePerRepPerMonth: 2,
      confirmationDeadline: '',
      closedDays: [],
      generalAllergyNotes: '',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not fetch policy' });
  }
});

// --- Create or update office policy ------------------------------------
router.post('/', requireAuth, async (req, res) => {
  try {
    const staff = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!staff) return res.status(404).json({ error: 'Staff not found' });

    const { maxVisitsPerRepPerMonth, maxVisitsPerCompanyPerMonth, maxMealsPerTypePerRepPerMonth, confirmationDeadline, closedDays, generalAllergyNotes } = req.body;

    // This same save also fires silently every time an office posts a slot
    // (the Post Slot screen's "Save All" re-sends Visit Policies alongside
    // it, whether or not anything on it actually changed) — so reps are
    // only notified below when something rep-visible actually differs from
    // what was already saved, not on every unrelated slot post.
    const existingPolicy = await prisma.officePolicy.findUnique({ where: { locationId: staff.locationId } });

    const policy = await prisma.officePolicy.upsert({
      where: { locationId: staff.locationId },
      update: {
        maxVisitsPerRepPerMonth: maxVisitsPerRepPerMonth || 4,
        maxVisitsPerCompanyPerMonth: maxVisitsPerCompanyPerMonth || 8,
        maxMealsPerTypePerRepPerMonth: maxMealsPerTypePerRepPerMonth || 2,
        // The confirmation-deadline box on the frontend always starts blank
        // (filled only by typing or picking a preset, never pre-populated
        // from what's already saved) — so a blank value here just means
        // "the office didn't touch this field," not "clear it." Omitting
        // the key entirely leaves whatever deadline was already saved
        // untouched, instead of wiping it out on every unrelated policy
        // save (e.g. posting a new slot via "Save All").
        ...(confirmationDeadline ? { confirmationDeadline } : {}),
        closedDays: closedDays || [],
        generalAllergyNotes: generalAllergyNotes || null,
      },
      create: {
        locationId: staff.locationId,
        maxVisitsPerRepPerMonth: maxVisitsPerRepPerMonth || 4,
        maxVisitsPerCompanyPerMonth: maxVisitsPerCompanyPerMonth || 8,
        maxMealsPerTypePerRepPerMonth: maxMealsPerTypePerRepPerMonth || 2,
        confirmationDeadline: confirmationDeadline || null,
        closedDays: closedDays || [],
        generalAllergyNotes: generalAllergyNotes || null,
      },
    });

    const policyChanged = !existingPolicy || [
      'maxVisitsPerRepPerMonth',
      'maxVisitsPerCompanyPerMonth',
      'maxMealsPerTypePerRepPerMonth',
      'confirmationDeadline',
      'generalAllergyNotes',
    ].some(field => (existingPolicy as any)[field] !== (policy as any)[field])
      || JSON.stringify([...existingPolicy.closedDays].sort()) !== JSON.stringify([...policy.closedDays].sort());
    if (policyChanged) notifyRepsOfPolicyChange(staff.locationId);

    res.json(policy);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save policy' });
  }
});

// --- List existing recurring slot templates for this office's location ----
router.get('/recurring', requireAuth, async (req, res) => {
  try {
    const staff = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!staff) return res.status(404).json({ error: 'Staff not found' });

    const templates = await prisma.recurringSlotTemplate.findMany({
      where: { locationId: staff.locationId },
      orderBy: { createdAt: 'desc' },
    });
    res.json(templates);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not fetch recurring slots' });
  }
});

// --- Create recurring slot template (expands into actual slots) --------
router.post('/recurring', requireAuth, async (req, res) => {
  try {
    const staff = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!staff) return res.status(404).json({ error: 'Staff not found' });

    const { daysOfWeek, startTime, endTime, eventType, endsAt } = req.body;
    if (!daysOfWeek || !startTime || !endTime || !eventType) {
      return res.status(400).json({ error: 'daysOfWeek, startTime, endTime, eventType required' });
    }

    const location = await prisma.location.findUnique({ where: { id: staff.locationId } });
    if (!location) return res.status(404).json({ error: 'Location not found' });

    const template = await prisma.recurringSlotTemplate.create({
      data: {
        locationId: staff.locationId,
        daysOfWeek,
        startTime,
        endTime,
        eventType,
        endsAt: endsAt ? new Date(endsAt) : null,
      },
    });

    // Immediately generate slots for the next 12 weeks
    await generateSlotsFromTemplate(staff.locationId, template, location.timezone);

    res.status(201).json(template);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not create recurring slot' });
  }
});

// Converts a wall-clock date/time as understood in a given IANA timezone
// into the correct UTC instant, accounting for that timezone's DST rules
// on that specific date. Needed because Render always runs the server
// itself in UTC — naively calling Date#setHours would apply the office's
// entered time-of-day as if it were UTC, which is off by the office's
// actual UTC offset (e.g. entering "12:00" for an Eastern-time office
// would store 12:00 UTC, which displays back as 8am Eastern).
function zonedWallClockToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const utcGuess = new Date(Date.UTC(year, month, day, hour, minute, 0, 0));
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(utcGuess).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {} as Record<string, string>);
  const asIfUtc = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour) % 24, Number(parts.minute), Number(parts.second),
  );
  const offset = asIfUtc - utcGuess.getTime();
  return new Date(utcGuess.getTime() - offset);
}

// Helper: expand a recurring template into actual Slot rows
async function generateSlotsFromTemplate(locationId: string, template: any, timezone: string) {
  const now = new Date();
  const endDate = template.endsAt || new Date(now.getTime() + 12 * 7 * 24 * 60 * 60 * 1000); // 12 weeks

  const [startHour, startMin] = template.startTime.split(':').map(Number);
  const [endHour, endMin] = template.endTime.split(':').map(Number);

  const daysMap: { [key: string]: number } = {
    SUNDAY: 0, MONDAY: 1, TUESDAY: 2, WEDNESDAY: 3, THURSDAY: 4, FRIDAY: 5, SATURDAY: 6,
  };

  const slots = [];
  let current = new Date(now);
  current.setHours(0, 0, 0, 0);

  while (current < endDate) {
    const dayName = Object.keys(daysMap).find(k => daysMap[k] === current.getDay());
    if (dayName && template.daysOfWeek.includes(dayName)) {
      const slotStart = zonedWallClockToUtc(current.getFullYear(), current.getMonth(), current.getDate(), startHour, startMin, timezone);
      const slotEnd = zonedWallClockToUtc(current.getFullYear(), current.getMonth(), current.getDate(), endHour, endMin, timezone);

      slots.push({
        locationId,
        startTime: slotStart,
        endTime: slotEnd,
        status: SlotStatus.OPEN,
        eventType: template.eventType,
      });
    }

    current.setDate(current.getDate() + 1);
  }

  await prisma.slot.createMany({ data: slots });
}

// --- Office's saved doctor/provider list ----------------------------------
// Reusable across every "post an open slot" submission, so an office with
// several doctors can tag each recurring schedule with a consistent name
// instead of retyping (and potentially misspelling) it each time.
router.get('/providers', requireAuth, async (req, res) => {
  try {
    const staff = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!staff) return res.status(404).json({ error: 'Staff not found' });

    const providers = await prisma.officeProvider.findMany({
      where: { locationId: staff.locationId },
      orderBy: { name: 'asc' },
    });
    res.json(providers);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not fetch providers' });
  }
});

router.post('/providers', requireAuth, async (req, res) => {
  try {
    const staff = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!staff) return res.status(404).json({ error: 'Staff not found' });

    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });

    // Reuse an existing one (case-insensitive) instead of creating a
    // near-duplicate if the office already saved this doctor under
    // slightly different casing.
    let provider = await prisma.officeProvider.findFirst({
      where: { locationId: staff.locationId, name: { equals: name, mode: 'insensitive' } },
    });
    if (!provider) {
      provider = await prisma.officeProvider.create({ data: { locationId: staff.locationId, name } });
    }
    res.status(201).json(provider);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save provider' });
  }
});

router.delete('/providers/:id', requireAuth, async (req, res) => {
  try {
    const staff = await prisma.staffUser.findUnique({ where: { id: req.user!.sub } });
    if (!staff) return res.status(404).json({ error: 'Staff not found' });

    const provider = await prisma.officeProvider.findUnique({ where: { id: req.params.id } });
    if (!provider || provider.locationId !== staff.locationId) {
      return res.status(404).json({ error: 'Provider not found' });
    }
    // Slots already tagged with this provider keep their providerId column
    // pointing at a row that's about to disappear — onDelete: SetNull on
    // that relation clears it automatically, so they just stop showing a
    // provider name instead of erroring.
    await prisma.officeProvider.delete({ where: { id: provider.id } });
    res.json({ message: 'Removed' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not remove provider' });
  }
});

export default router;
