/** A rotation is clockwise relative to the displayed scan, after EXIF. No photo
 * is changed just because a review note exists. Only known suggestions are previewable. */
export type Turn = 90 | 180 | 270;
export type PhotoTurn = { photoId: string; degrees: Turn };

function angle(value: string): Turn {
  return value === '180°' ? 180 : value === '90° left' ? 270 : 90;
}

export function suggestedTurns(note: { field: string; reason: string } | null, images: {id: string}[]): PhotoTurn[] {
  if (note?.field !== 'photos' || typeof note.reason !== 'string') return [];
  const match = /^(front|back) photo is sideways\. rotate it (90° left|90° right|180°)(?: and the back (90° left|90° right|180°))? before listing\.$/
    .exec(note.reason.trim().toLowerCase());
  if (!match || (match[1] === 'back' && match[3])) return [];
  const first = images[match[1] === 'front' ? 0 : 1];
  if (!first || (match[3] && !images[1])) return [];
  const result = [{ photoId: first.id, degrees: angle(match[2]) }];
  if (match[3]) result.push({ photoId: images[1].id, degrees: angle(match[3]) });
  return result;
}
