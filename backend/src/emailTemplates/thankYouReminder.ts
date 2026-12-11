// src/emailTemplates/thankYouReminder.ts
// Shared HTML for the one-week "thank you for signing up" email — used by
// both the real cron (auth.routes.ts's check-thank-you-reminders) and the
// admin test-send route (admin.routes.ts's send-thank-you-preview), so the
// two never drift apart. extraFooterHtml lets the admin preview route tack
// on a "this is a test" disclaimer without touching the real copy.
import { emailLogoHeader, emailLoginButton, emailHelpButton } from '../email';

export function thankYouRepHtml(firstName: string, extraFooterHtml = ''): string {
  return `${emailLogoHeader()}<p>Hi ${firstName},</p><p>It's been a week since you joined Arrowhead Access — thank you for signing up! We hope you're finding it easy to browse open visit slots and connect with offices.</p><p>If you have any questions or need a hand with anything, we're happy to help — just reach out anytime.</p>${emailLoginButton()}${emailHelpButton()}${extraFooterHtml}`;
}

export function thankYouOfficeHtml(locationName: string, extraFooterHtml = ''): string {
  return `${emailLogoHeader()}<p>Hi there,</p><p>It's been a week since <strong>${locationName}</strong> joined Arrowhead Access — thank you for signing up! We hope posting open slots and connecting with reps has been easy so far.</p><p>If you have any questions or need a hand with anything, we're happy to help — just reach out anytime.</p>${emailLoginButton()}${emailHelpButton()}${extraFooterHtml}`;
}
