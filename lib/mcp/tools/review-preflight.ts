import { z } from 'zod';
import prisma from '../../prisma';
import { cardNeedsReview, missingFieldLabels, REVIEW_LABEL } from '../../card-completeness';
import { reviewFlags } from '../../card-drafts';
import { orderCardPhotos } from '../../card-photos';
import { ebayScheduleTimestamp } from '../../export-csv';
import { listingProfileView, parseListingProfilePatch } from '../../export-profile';
import { registerTool } from '../registry';

const MAX_LOTS = 12;
const MAX_CARDS = 500;
const MAX_REPORTED_ROWS = 100;

registerTool({
  name: 'lots_review_preflight',
  description: 'Read-only eBay handoff for up to 12 card lots. Groups draft blockers, uncertain fields, photo issues, missing or mismatched listing settings, review counts, asking totals, and review paths. Optional expectedProfile checks the seller’s requested settings. Never contacts eBay, saves an approval, schedules, or publishes. Seller draft review and exact marketplace preview/approval still apply.',
  effect: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      lotIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_LOTS },
      expectedProfile: { type: 'object', additionalProperties: true, description: 'Only settings the seller requested; same fields as a listing profile update.' },
    },
    required: ['lotIds'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const { lotIds, expectedProfile } = z.object({
      lotIds: z.array(z.string().uuid()).min(1).max(MAX_LOTS),
      expectedProfile: z.record(z.unknown()).optional(),
    }).strict().parse(args);
    const ids = [...new Set(lotIds)];
    const expected = expectedProfile && Object.keys(expectedProfile).length
      ? parseListingProfilePatch(expectedProfile)
      : { data: {}, errors: [] };
    if (expected.errors.length) throw new Error(expected.errors.join('; '));
    const records = await prisma.lot.findMany({
      where: { id: { in: ids }, userEmail: ctx.accountId },
      include: {
        exportProfile: true,
        _count: { select: { cardItems: true } },
        cardItems: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          take: MAX_CARDS,
          include: { images: { orderBy: { sortOrder: 'asc' } } },
        },
      },
    });
    if (records.length !== ids.length) throw new Error('One or more lots were not found');
    const now = Date.now();
    const lots = ids.map((id) => {
      const lot = records.find((candidate) => candidate.id === id)!;
      const profile = lot.exportProfile;
      const view = listingProfileView(profile);
      const settingsBlockers: string[] = [];
      if (!profile) settingsBlockers.push('No saved eBay card-lot listing profile');
      else if (![profile.itemLocationCity, profile.itemLocationState, profile.itemLocationZip].every((field) => field?.trim())) {
        settingsBlockers.push('Missing ship-from city, state, or ZIP');
      }
      if (profile?.scheduleMode === 'Scheduled') {
        const start = ebayScheduleTimestamp(profile, 0);
        if (!start || new Date(start + 'Z').getTime() < now + 5 * 60 * 1000) {
          settingsBlockers.push('Scheduled launch needs a date and time at least five minutes ahead, or use Immediate for manual launch');
        }
      }
      const profileDifferences = Object.entries(expected.data).flatMap(([field, requested]) => {
        const actual = view.settings[field]?.value ?? null;
        return actual === requested ? [] : [{ field, requested, actual }];
      });
      let listed = 0, draftCount = 0, awaitingReview = 0, totalCents = 0, priceCount = 0, blockerRows = 0, issueRows = 0;
      const rowIssues: { row: number; title: string | null; blockers: string[]; checks: string[] }[] = [];
      lot.cardItems.forEach((card, index) => {
        if (card.ebayItemId || card.etsyListingId || card.status === 'Listed') { listed++; return; }
        draftCount++;
        if (cardNeedsReview(card)) awaitingReview++;
        if (card.salePrice != null) { priceCount++; totalCents += Math.round(Number(card.salePrice) * 100); }
        const flags = reviewFlags(card, profile?.listingType);
        const blockers = [...new Set([
          ...missingFieldLabels(card).filter((label) => label !== REVIEW_LABEL).map((label) => 'Missing or invalid: ' + label),
          ...flags.filter((flag) => flag.level === 'blocker').map((flag) => flag.message),
        ])];
        const checks = [
          ...orderCardPhotos(card.images).flags,
          ...flags.filter((flag) => flag.level === 'check' && flag.message.startsWith('ChatGPT is unsure:')).map((flag) => flag.message),
        ];
        if (blockers.length) blockerRows++;
        if (blockers.length || checks.length) {
          issueRows++;
          if (rowIssues.length < MAX_REPORTED_ROWS) rowIssues.push({ row: index + 1, title: card.title, blockers, checks });
        }
      });
      const completeScan = lot.cardItems.length === lot._count.cardItems;
      return {
        lotId: id, lotName: lot.name, reviewPath: '/lots/' + id, completeScan, scanned: lot.cardItems.length,
        totalCards: lot._count.cardItems, draftCount, listed, awaitingReview, priceCount, askingTotal: totalCents / 100,
        profileSaved: view.saved, settingsBlockers, profileDifferences, blockerRows, issueRows, rowIssues,
        omittedIssueRows: issueRows - rowIssues.length,
        readyForSellerReview: completeScan && draftCount > 0 && !settingsBlockers.length && !profileDifferences.length && !blockerRows,
      };
    });
    return { lots, canPublish: false, checkScope: 'Local draft/profile checks only. No marketplace validation, review approval, or publication.' };
  },
});
