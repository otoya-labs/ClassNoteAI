import { fetch } from '@tauri-apps/plugin-http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError, httpFetch, redactUrl } from '../httpClient';

const mocked = vi.mocked(fetch);
const reply = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers });
/** A request that only ends when its signal aborts. */
const hang = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('Request cancelled')));
  });

describe('httpClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocked.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries a GET after a network failure and a 503', async () => {
    mocked
      .mockRejectedValueOnce('error sending request')
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(200));
    const result = httpFetch('https://example.com/models');
    await vi.runAllTimersAsync();
    expect((await result).status).toBe(200);
    expect(mocked).toHaveBeenCalledTimes(3);
  });

  it('never retries a POST', async () => {
    mocked.mockRejectedValue('error sending request');
    await expect(httpFetch('https://example.com/x', { method: 'POST' }))
      .rejects.toMatchObject({ kind: 'network', message: 'error sending request' });
    expect(mocked).toHaveBeenCalledTimes(1);
  });

  it('returns other error statuses to the caller without retrying', async () => {
    mocked.mockResolvedValue(reply(401));
    expect((await httpFetch('https://example.com/x')).status).toBe(401);
    expect(mocked).toHaveBeenCalledTimes(1);
  });

  it('does not sit through a long Retry-After', async () => {
    mocked.mockResolvedValue(reply(429, { 'retry-after': '3600' }));
    expect((await httpFetch('https://example.com/x')).status).toBe(429);
    expect(mocked).toHaveBeenCalledTimes(1);
  });

  it('gives up after the timeout with a TimeoutError', async () => {
    mocked.mockImplementation(hang);
    const result = httpFetch('https://example.com/x', { timeoutMs: 1000 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1000);
    const error = await result;
    expect(error).toBeInstanceOf(HttpError);
    expect(error.name).toBe('TimeoutError');
    expect(mocked).toHaveBeenCalledTimes(1);
  });

  it('keeps the original error when the caller cancels', async () => {
    mocked.mockImplementation(hang);
    const controller = new AbortController();
    const result = httpFetch('https://example.com/x', { signal: controller.signal }).catch((e) => e);
    controller.abort();
    const error = await result;
    expect(error).not.toBeInstanceOf(HttpError);
    expect(error.message).toBe('Request cancelled');
    expect(mocked).toHaveBeenCalledTimes(1);
  });

  it('still aborts a response body after the headers arrived', async () => {
    mocked.mockResolvedValue(reply(200));
    const controller = new AbortController();
    await httpFetch('https://example.com/x', { signal: controller.signal });
    controller.abort();
    expect(mocked.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('keeps secrets out of logs and error messages', async () => {
    const secretUrl = 'https://canvas.example.edu/feeds/calendars/user_AbCdEf0123456789.ics?token=hunter2';
    mocked.mockRejectedValue(new Error(`error sending request for url (${secretUrl})`));
    const result = httpFetch(secretUrl, {
      retries: 0,
      headers: { Authorization: 'Bearer sk-secret' },
    }).catch((e) => e);
    const error = await result;
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls) + error.message;
    expect(logged).not.toMatch(/hunter2|AbCdEf|sk-secret/);
    expect(redactUrl(secretUrl)).toBe('https://canvas.example.edu/feeds/***');
  });
});
