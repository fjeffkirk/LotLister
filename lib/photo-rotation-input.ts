import { z } from 'zod';
import { MAX_ROTATION_CARDS } from './card-rotation';

export const photoRotationInput = z.object({
  lotId: z.string().uuid(),
  edits: z.array(z.object({
    cardId: z.string().uuid(),
    expectedVersion: z.string().datetime(),
    photos: z.array(z.object({
      photoId: z.string().uuid(),
      degrees: z.union([z.literal(90), z.literal(180), z.literal(270)]),
    }).strict()).min(1).max(12),
  }).strict()).min(1).max(MAX_ROTATION_CARDS),
}).strict().refine(({ edits }) => new Set(edits.map(e => e.cardId)).size === edits.length, 'Use each card only once');
