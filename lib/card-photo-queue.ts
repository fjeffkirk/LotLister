// Sharp's concurrency setting only limits threads within a single image.
// Next.js may bundle each route separately, so share one queue per process.
// Only completion signals are shared, never card data, errors or buffers.
const state = globalThis as typeof globalThis & { lotListerPhotoTail?: Promise<void> };

/** Run one sheet or one photo at a time. Keep transactions outside this slot. */
export async function withPhotoSlot<T>(work: () => Promise<T>): Promise<T> {
  const previous = state.lotListerPhotoTail;
  let release!: () => void;
  state.lotListerPhotoTail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}
