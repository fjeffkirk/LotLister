import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRemoteImage } from '../lib/etsy-drafts';
import { ETSY_IMAGE_MAX_BYTES } from '../lib/etsy-product';

vi.mock('dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34' }] }));
afterEach(() => vi.unstubAllGlobals());

describe('bounded remote photo downloads', () => {
  it('stops a chunked response at the byte limit without waiting for the rest', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(ETSY_IMAGE_MAX_BYTES));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    const fetch = vi.fn().mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'image/jpeg' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(loadRemoteImage('https://example.org/card.jpg')).rejects.toThrow('larger than 10 MB');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('shares the deadline across redirects and returns unmodified photo bytes', async () => {
    const bytes = Buffer.from([255, 216, 255, 217]);
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/scan.jpg' } }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } }));
    vi.stubGlobal('fetch', fetch);
    const file = await loadRemoteImage('https://example.org/card.jpg');
    expect(file).toEqual({ bytes, type: 'image/jpeg', filename: 'scan.jpg' });
    const signal = fetch.mock.calls[0][1].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(fetch.mock.calls[1][1].signal).toBe(signal);
  });
});
