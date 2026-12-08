// With Node, Playwright and Google Chrome installed: node --test tests/video-favorites.test.cjs
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');

const lean = path.join(__dirname, '../app/src/main/assets/lean.js');
const blankVideo = path.join(__dirname, 'fixtures/blank.webm');
const video = {
  id: '456',
  video: { playAddr: 'https://tiktok.test/video.webm' },
  author: { id: '123', uniqueId: 'creator', secUid: 'creator-key' },
};

async function openFeed(page, { collected = false, signedIn = true, cached = false, nativePage = false } = {}) {
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    localStorage.setItem('falcon-auto-next', '0');
    const attachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (options) {
      return attachShadow.call(this, this.id === 'falcon-lean' ? { mode: 'open' } : options);
    };
  });
  if (cached) await page.addInitScript(cachedVideo => {
    localStorage.setItem('falcon-lean-next', JSON.stringify({ at: Date.now(), items: [cachedVideo] }));
  }, { id: video.id, srcs: [video.video.playAddr], author: video.author, handle: video.author.uniqueId,
    desc: '', name: 'Creator', saved: false });
  await page.addInitScript({ path: lean });
  if (nativePage) await page.addInitScript({ path: path.join(__dirname, '../app/src/main/assets/tv.js') });
  await page.route('https://tiktok.test/**', route => {
    switch (new URL(route.request().url()).pathname) {
      case '/foryou':
        return route.fulfill({ contentType: 'text/html', body: `
          <!doctype html>
          <script type="application/json" id="__UNIVERSAL_DATA_FOR_REHYDRATION__">
            ${JSON.stringify({ __DEFAULT_SCOPE__: {
              'webapp.app-context': { language: 'fr', csrfToken: 'test-token' },
              'webapp.foryou.video': { itemList: [{ ...video, collected }, { ...video, id: '457', collected }] },
            } })}
          </script>
          <script>
            fetch('/api/bootstrap/?aid=1988&user_is_login=${signedIn}');
            addEventListener('popstate', () => {
              document.querySelector('[data-e2e="favorite-icon"]')?.remove();
              if (!location.pathname.endsWith('/video/456')) return;
              const button = document.createElement('button');
              button.dataset.e2e = 'favorite-icon';
              button.textContent = 'Ajouter aux Favoris TikTok';
              button.addEventListener('click', () => { button.textContent = 'Retirer des Favoris TikTok'; });
              document.body.append(button);
            });
          </script>` });
      case '/video.webm':
        return route.fulfill({ path: blankVideo, contentType: 'video/webm' });
      default:
        return route.fulfill({ json: {} });
    }
  });
  await page.goto('https://tiktok.test/foryou');
  await page.locator('.rail').waitFor();
}

async function focusFavorites(page) {
  await page.keyboard.press('ArrowRight');
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown');
}

test('favorites in the video action rail', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());

  await t.test('adds and removes a favorite from the same button', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await openFeed(page);
    let confirmSave;
    const firstSave = new Promise(resolve => { confirmSave = resolve; });
    const actions = [];
    await page.route('**/api/item/collect/?*', async route => {
      const request = route.request();
      const params = new URL(request.url()).searchParams;
      actions.push([request.method(), params.get('itemId'), params.get('secUid'), params.get('action')]);
      if (actions.length === 1) await firstSave;
      return route.fulfill({ json: { statusCode: 0 } });
    });

    await focusFavorites(page);
    const save = page.getByRole('button', { name: 'Enregistrer', exact: true }).and(page.locator('.focused'));
    const unsave = page.getByRole('button', { name: 'Retirer des favoris', exact: true }).and(page.locator('.focused'));
    await save.waitFor();
    await page.keyboard.press('Enter');
    await save.and(page.locator('[aria-busy="true"]')).waitFor();
    await page.keyboard.press('Enter');
    confirmSave();
    await unsave.waitFor();
    await page.getByText('Vidéo ajoutée aux favoris', { exact: true }).waitFor();

    await page.keyboard.press('Enter');
    await save.waitFor();
    await page.getByText('Vidéo retirée des favoris', { exact: true }).waitFor();
    assert.deepEqual(actions, [
      ['POST', '456', 'creator-key', '1'],
      ['POST', '456', 'creator-key', '2'],
    ]);
  });

  await t.test('uses fresh feed status for a cached video', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await openFeed(page, { collected: true, cached: true });
    await focusFavorites(page);
    await page.getByRole('button', { name: 'Retirer des favoris', exact: true }).and(page.locator('.focused')).waitFor();
  });

  await t.test('can save when the favorite status lookup is unavailable', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await openFeed(page, { collected: null });
    let action;
    await page.route('**/api/item/collect/?*', route => {
      action = new URL(route.request().url()).searchParams.get('action');
      return route.fulfill({ json: { statusCode: 0 } });
    });
    await focusFavorites(page);
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).and(page.locator('.focused')).waitFor();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Retirer des favoris', exact: true }).and(page.locator('.focused')).waitFor();
    assert.equal(action, '1');
  });

  await t.test('opens and focuses TikTok’s favorite button after the direct request is rejected', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await openFeed(page, { nativePage: true });
    let writes = 0;
    await page.route('**/api/item/collect/?*', route => {
      writes++;
      return route.fulfill({ json: { statusCode: 1 } });
    });
    await page.route('**/api/item/detail/?*', route => route.fulfill({ json: {
      itemInfo: { itemStruct: { id: '456', collected: true } },
    } }));
    await focusFavorites(page);
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).and(page.locator('.focused')).waitFor();
    await page.keyboard.press('Enter');
    await page.waitForURL('**/@creator/video/456');
    await page.getByRole('button', { name: 'Ajouter aux Favoris TikTok', exact: true }).waitFor();
    await page.locator('#falcon-ring.on').waitFor();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Retirer des Favoris TikTok', exact: true }).waitFor();
    assert.equal(writes, 1);
    assert.equal(await page.evaluate(() => window.falconTv.back()), true);
    await page.waitForURL('**/foryou');
    await page.getByRole('button', { name: 'Retirer des favoris', exact: true }).and(page.locator('.focused')).waitFor();
  });

  await t.test('checks TikTok when the video has no favorite status', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await openFeed(page, { collected: null });
    await page.route('**/api/item/detail/?*', route => route.fulfill({ json: {
      itemInfo: { itemStruct: { id: new URL(route.request().url()).searchParams.get('itemId'), collected: true } },
    } }));
    await focusFavorites(page);
    await page.getByRole('button', { name: 'Retirer des favoris', exact: true }).and(page.locator('.focused')).waitFor();
  });

  await t.test('shows sign-in guidance when a guest presses Save', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await openFeed(page, { signedIn: false });
    await focusFavorites(page);
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).and(page.locator('.focused')).waitFor();
    await page.keyboard.press('Enter');
    await page.getByText('Appuie sur Menu pour te connecter et enregistrer des vidéos.', { exact: true }).waitFor();
  });

  await t.test('Not interested still removes a video from For You', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await openFeed(page);
    let submitted;
    await page.route('**/api/dislike/item/?*', route => {
      const request = route.request();
      const params = new URL(request.url()).searchParams;
      submitted = [request.method(), params.get('item_id'), params.get('item_author_id')];
      return route.fulfill({ json: { status_code: 0 } });
    });
    for (const key of ['ArrowRight', 'ArrowDown', 'Enter']) await page.keyboard.press(key);
    await page.waitForFunction(() => window.falconLean.debug().feed === 1);
    assert.deepEqual(submitted, ['POST', '456', '123']);
    assert.equal(await page.evaluate(() => window.falconLean.debug().now.id), '457');
  });
});
