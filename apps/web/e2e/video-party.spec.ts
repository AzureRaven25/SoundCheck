import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { FIXTURE_TRACK, fakeMicrophone, seedFixtureTrack, signUp } from './helpers';

// A phone as the mic for a YouTube sing-along: lyrics with the word wipe on the phone, a tuner showing the sung
// note, voice through the TV with the singer's own level, and the lyrics score on TV and phone.
// Headless Chromium can't play YouTube's video, so the host's song clock is driven through the dev-only hook.
test.use({ permissions: ['microphone'] });
test.beforeAll(seedFixtureTrack);

/** A mono WAV (30 s unless asked): a voice-like tone moving between A3 and E4 every half second. */
function singingWav(seconds = 30): string {
  const sr = 16000, n = sr * seconds;
  const data = Buffer.alloc(44 + n * 2);
  data.write('RIFF', 0); data.writeUInt32LE(36 + n * 2, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(sr, 24);
  data.writeUInt32LE(sr * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(n * 2, 40);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const f = Math.floor(i / (sr / 2)) % 2 ? 329.63 : 220;
    ph += (2 * Math.PI * f) / sr;
    const v = 0.4 * Math.sin(ph) + 0.15 * Math.sin(2 * ph) + 0.08 * Math.sin(3 * ph);
    data.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  const p = path.join(os.tmpdir(), `soundcheck-e2e-sing-${process.pid}.wav`);
  fs.writeFileSync(p, data);
  return p;
}

type HostW = { __soundcheckStage: { clock: { videoTime: () => number; onState: ((s: string) => void) | null } } };

test('a phone sings along to a YouTube song: lyrics, tuner, voice on the TV, and a score', async ({ page, browser }) => {
  test.skip(!process.env.E2E_SB_URL, 'set E2E_SB_URL / E2E_SB_SERVICE');
  test.setTimeout(180_000);
  const wav = singingWav();
  await signUp(page, 'Video Host');
  await page.goto(`/stage/${FIXTURE_TRACK}?video=1`);
  await page.getByLabel('Kind of video').selectOption('original');
  await page.getByLabel('YouTube link').fill('pKtLNYNWbBw');
  await page.getByRole('button', { name: 'Use video' }).click();
  await expect(page.getByTestId('main-video').locator('iframe')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('radio', { name: /Phones as mics/ }).click();
  await page.getByRole('button', { name: 'Open the party' }).click();
  const code = (await page.getByTestId('pairing-code').textContent({ timeout: 15_000 }))!.trim();

  const ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const phone = await ctx.newPage();
  await fakeMicrophone(phone, wav);
  await phone.goto(`/join/${code}`);
  await phone.getByLabel('Stage name').fill('Cleo');
  await phone.getByRole('button', { name: 'Join' }).click();
  await phone.getByRole('button', { name: 'Turn on my microphone' }).click();
  await expect(phone.getByText('Waiting for the song')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('list', { name: 'Singers' }).getByText('mic ready')).toBeVisible({ timeout: 15_000 });

  // voices through the TV, with the karaoke echo; the phone gets its own level control
  await page.getByLabel('Hear singers through the speakers').check();
  await expect(page.getByLabel('Echo')).toBeVisible();
  await expect(phone.getByText('Your voice is on the TV')).toBeVisible({ timeout: 20_000 });
  await phone.getByLabel('My voice volume on the TV').fill('1.5');

  await page.getByRole('button', { name: 'Start singing' }).click();
  await page.evaluate(() => {
    const c = (window as unknown as HostW).__soundcheckStage.clock;
    const t0 = performance.now();
    c.videoTime = () => 1.5 + (performance.now() - t0) / 1000;
    c.onState?.('playing');
  });
  await expect(phone.getByText('● Live')).toBeVisible({ timeout: 10_000 });
  await phone.evaluate(() => (window as unknown as { __fakeMicSing: (s: number) => void }).__fakeMicSing(0));
  await expect(phone.locator('[data-line="cur"]')).toHaveText('Hello from the testing stage', { timeout: 10_000 });
  await expect(phone.getByText(/^(A3|E4)$/)).toBeVisible({ timeout: 10_000 });   // the tuner hears the fake singer

  // line 1 (2–8 s) was sung through: the TV cheers when line 2 starts
  await expect(page.getByText(/^(Perfect|Great|Nice)!$/)).toBeAttached({ timeout: 15_000 });
  await page.waitForTimeout(2_000);
  if (process.env.E2E_SHOTS) {
    await phone.screenshot({ path: `${process.env.E2E_SHOTS}/video-party-phone.png` });
    await page.screenshot({ path: `${process.env.E2E_SHOTS}/video-party-host.png` });
  }
  await page.getByRole('button', { name: 'Finish and score' }).click();
  await expect(page.getByText('Cleo').first()).toBeVisible({ timeout: 30_000 });
  await expect(phone.getByRole('dialog', { name: 'Your score' })).toBeVisible({ timeout: 30_000 });
  // Cleo joined without logging in: guests score together on the host's account
  await expect(page.getByRole('status', { name: 'Guest score' })).toContainText('Guests combined · 1 phone');
  await ctx.close();
  await page.waitForTimeout(1_500);
  await page.goto('/library?tab=sung');
  const row = page.getByRole('list', { name: 'Songs you sang' }).getByRole('listitem').first();
  await expect(row).toContainText('Testing Stage', { timeout: 15_000 });
  await expect(row).toContainText('party');
  await expect(row).not.toContainText('not scored');
  fs.rmSync(wav, { force: true });
});

test('sing history: a take is recorded even when you leave without finishing, and counts as a song sung', async ({ page }) => {
  test.skip(!process.env.E2E_SB_URL, 'set E2E_SB_URL / E2E_SB_SERVICE');
  test.setTimeout(120_000);
  const wav = singingWav(35);
  await fakeMicrophone(page, wav);
  await signUp(page, 'History Singer');
  await page.goto(`/stage/${FIXTURE_TRACK}?video=1`);
  await page.getByLabel('Kind of video').selectOption('original');
  await page.getByLabel('YouTube link').fill('pKtLNYNWbBw');
  await page.getByRole('button', { name: 'Use video' }).click();
  // sing over the original (the fixture's karaoke video isn't lined up, so it would be checked by ear first)
  await page.getByRole('radio', { name: 'Original song' }).click();
  await expect(page.getByTestId('main-video').locator('iframe')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Start singing' }).click();
  await page.waitForTimeout(1500);   // mic calibration
  await page.evaluate(() => {
    const c = (window as unknown as HostW).__soundcheckStage.clock as unknown as { videoTime: () => number; isPlaying: () => boolean };
    const t0 = performance.now();
    c.videoTime = () => 1 + (performance.now() - t0) / 1000;
    c.isPlaying = () => true;
    (window as unknown as { __fakeMicSing: (s: number) => void }).__fakeMicSing(0);
  });
  // a take counts as a song sung from 20 s of voiced singing
  await page.waitForTimeout(26_000);
  await page.getByRole('link', { name: 'Leave Stage' }).click();          // no Finish: still recorded
  await page.waitForURL(/\/track\//);
  await page.waitForTimeout(1_000);
  await page.goto('/library?tab=sung');
  const row = page.getByRole('list', { name: 'Songs you sang' }).getByRole('listitem').first();
  await expect(row).toContainText('Testing Stage', { timeout: 15_000 });
  await expect(row).toContainText('not scored');
  await page.goto('/leaderboards');
  await expect(page.getByRole('region', { name: 'Your stats' })).toContainText(/Songs sung\s*1/);
  fs.rmSync(wav, { force: true });
});

test('host controls: reorder and remove requests, mute and remove singers, take turns', async ({ page, browser }) => {
  test.skip(!process.env.E2E_SB_URL, 'set E2E_SB_URL / E2E_SB_SERVICE');
  test.setTimeout(150_000);
  const wav = singingWav();
  await signUp(page, 'Party Boss');
  await page.goto(`/stage/${FIXTURE_TRACK}?video=1`);
  await page.getByLabel('Kind of video').selectOption('original');
  await page.getByLabel('YouTube link').fill('pKtLNYNWbBw');
  await page.getByRole('button', { name: 'Use video' }).click();
  await page.getByRole('radio', { name: /Phones as mics/ }).click();
  await page.getByRole('button', { name: 'Open the party' }).click();
  const code = (await page.getByTestId('pairing-code').textContent({ timeout: 15_000 }))!.trim();

  const join = async (name: string) => {
    const ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    await fakeMicrophone(p, wav);
    await p.goto(`/join/${code}`);
    await p.getByLabel('Stage name').fill(name);
    await p.getByRole('button', { name: 'Join' }).click();
    await p.getByRole('button', { name: 'Turn on my microphone' }).click();
    await expect(p.getByText('Waiting for the song')).toBeVisible({ timeout: 15_000 });
    return { ctx, p };
  };
  const dee = await join('Dee');
  const eli = await join('Eli');
  for (const song of ['Stand by Me', 'I Will Survive']) {
    if (!(await dee.p.getByPlaceholder('Search songs').isVisible())) await dee.p.getByRole('button', { name: /Request a song/ }).click();
    await dee.p.getByPlaceholder('Search songs').fill(song);
    await dee.p.getByRole('button', { name: new RegExp(song) }).first().click();
    await expect(dee.p.getByText('Added to the queue')).toBeVisible();
  }
  const queue = page.getByRole('list', { name: 'Manage queue' });
  await expect(queue.getByRole('listitem')).toHaveCount(2, { timeout: 15_000 });
  await expect(queue.getByRole('listitem').first()).toContainText('Stand by Me');
  await page.getByRole('button', { name: 'Play I Will Survive next' }).click();
  await expect(queue.getByRole('listitem').first()).toContainText('I Will Survive');
  await page.getByRole('button', { name: 'Remove Stand by Me from the queue' }).click();
  await expect(queue.getByRole('listitem')).toHaveCount(1);

  await page.getByRole('button', { name: 'Mute Dee' }).click();
  await expect(dee.p.getByText('Your mic is muted')).toBeVisible();
  await page.getByRole('button', { name: 'Unmute Dee' }).click();
  await page.getByLabel('Take turns').check();
  await expect(page.getByRole('status').filter({ hasText: 'Next up to sing:' })).toBeVisible();

  await page.getByRole('button', { name: 'Remove Eli from the party' }).click();
  await expect(eli.p.getByText('The host removed you from this party.')).toBeVisible({ timeout: 10_000 });
  await dee.ctx.close(); await eli.ctx.close();
  fs.rmSync(wav, { force: true });
});

test('duet and battle: lines alternate between two phones, and a battle crowns a winner', async ({ page, browser }) => {
  test.skip(!process.env.E2E_SB_URL, 'set E2E_SB_URL / E2E_SB_SERVICE');
  test.setTimeout(180_000);
  const wav = singingWav();
  await signUp(page, 'Duet Host');
  await page.goto(`/stage/${FIXTURE_TRACK}?video=1`);
  await page.getByLabel('Kind of video').selectOption('original');
  await page.getByLabel('YouTube link').fill('pKtLNYNWbBw');
  await page.getByRole('button', { name: 'Use video' }).click();
  await page.getByRole('radio', { name: /Phones as mics/ }).click();
  await page.getByRole('button', { name: 'Open the party' }).click();
  const code = (await page.getByTestId('pairing-code').textContent({ timeout: 15_000 }))!.trim();
  const join = async (name: string) => {
    const ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    await fakeMicrophone(p, wav);
    await p.goto(`/join/${code}`);
    await p.getByLabel('Stage name').fill(name);
    await p.getByRole('button', { name: 'Join' }).click();
    await p.getByRole('button', { name: 'Turn on my microphone' }).click();
    await expect(p.getByText('Waiting for the song')).toBeVisible({ timeout: 15_000 });
    return { ctx, p };
  };
  const ana = await join('Ana');
  const bo = await join('Bo');
  await expect(page.getByRole('list', { name: 'Singers' }).getByText('mic ready')).toHaveCount(2, { timeout: 15_000 });

  const play = async () => {
    await page.getByRole('button', { name: 'Start singing' }).click();
    await page.evaluate(() => {
      const c = (window as unknown as HostW).__soundcheckStage.clock;
      const t0 = performance.now();
      c.videoTime = () => 2.5 + (performance.now() - t0) / 1000;
      c.onState?.('playing');
    });
    for (const x of [ana, bo]) await x.p.evaluate(() => (window as unknown as { __fakeMicSing: (s: number) => void }).__fakeMicSing(0));
  };

  // duet: Ana has lines 1, 3; Bo has lines 2, 4
  await page.getByLabel('Party mode').selectOption('duet');
  await expect(page.getByText(/Ana sing lines 1, 3, 5…; Bo sing lines 2, 4, 6…/)).toBeVisible();
  await play();
  await expect(page.getByText('Ana’s line')).toBeVisible({ timeout: 10_000 });
  await expect(ana.p.getByText('Your line!')).toBeVisible({ timeout: 10_000 });
  await expect(bo.p.getByText('Their line')).toBeVisible();
  await page.waitForTimeout(7_000);   // into line 2 (8 s)
  await expect(bo.p.getByText('Your line!')).toBeVisible({ timeout: 5_000 });
  await page.getByRole('button', { name: 'Finish and score' }).click();
  await expect(page.getByRole('dialog', { name: 'Results' })).toContainText('Ana', { timeout: 30_000 });
  await expect(page.getByRole('dialog', { name: 'Results' })).toContainText('Bo');

  // battle: both sing everything, the TV names a winner
  await page.getByRole('button', { name: 'Sing again' }).click();
  await page.getByLabel('Party mode').selectOption('battle');
  await play();
  await expect(ana.p.getByText('Battle! Out-sing everyone')).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(6_000);
  await page.getByRole('button', { name: 'Finish and score' }).click();
  await expect(page.getByRole('status', { name: 'Battle result' })).toContainText(/wins by|tie/, { timeout: 30_000 });
  await ana.ctx.close(); await bo.ctx.close();
  fs.rmSync(wav, { force: true });
});
