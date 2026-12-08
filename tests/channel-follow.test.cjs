// With Node, Playwright and Google Chrome installed: node --test tests/channel-follow.test.cjs
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');

const lean = path.join(__dirname, '../app/src/main/assets/lean.js');
const author = { id: '123', secUid: 'creator-key', uniqueId: 'creator', nickname: 'Creator' };
const video = { id: '456', author, video: { playAddr: 'https://tiktok.test/video.mp4' } };
const pageData = scope =>
  `<script type="application/json" id="__UNIVERSAL_DATA_FOR_REHYDRATION__">${JSON.stringify({ __DEFAULT_SCOPE__: scope })}</script>`;

async function openChannel(page, { relation = 0, signedIn = true, own = false, fallback = false, empty = false,
  profileUnavailable = false, feedRelation, searchStatus } = {}) {
  const context = { language: 'en', csrfToken: 'test-token', user: signedIn ? { uid: own ? author.id : '789' } : undefined };
  const feedVideo = { ...video, author: { ...author, relation: feedRelation } };
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    const attachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (options) {
      return attachShadow.call(this, this.id === 'falcon-lean' ? { mode: 'open' } : options);
    };
  });
  await page.addInitScript({ path: lean });
  await page.route('https://tiktok.test/**', route => {
    const url = new URL(route.request().url());
    const userInfo = { user: { ...author, relation } };
    switch (url.pathname) {
      case '/foryou':
        return route.fulfill({ contentType: 'text/html', body: `
          <!doctype html>
          ${pageData({ 'webapp.app-context': context, 'webapp.foryou.video': { itemList: [feedVideo] } })}
          <script>fetch('/api/bootstrap/?aid=1988&user_is_login=${signedIn}');</script>` });
      case '/api/user/detail/':
        return route.fulfill({ json: fallback ? {} : { userInfo } });
      case '/@creator':
        if (profileUnavailable) return route.fulfill({ status: 403 });
        return route.fulfill({ contentType: 'text/html', body: pageData({ 'webapp.app-context': context,
          'webapp.user-detail': { userInfo } }) });
      case '/api/search/user/full/':
        return route.fulfill({ json: { status_code: 0, user_list: [
          { user_info: { unique_id: 'similar', follow_status: 0 } },
          { user_info: { unique_id: author.uniqueId, uid: author.id, sec_uid: author.secUid, follow_status: searchStatus } },
        ] } });
      case '/api/post/item_list/':
        return route.fulfill({ json: { statusCode: 0, itemList: empty ? [] : [video], hasMore: false } });
      case '/video.mp4':
        return route.fulfill({ status: 204 });
      default:
        return route.fulfill({ json: {} });
    }
  });
  await page.goto('https://tiktok.test/foryou');
  await page.locator('.rail').waitFor();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.locator('.profile').waitFor();
  if (!empty) await page.locator('.tile.focused').waitFor();
}

test('the creator follow button works with the TV remote', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());

  await t.test('reads a mutual follow from the profile page and confirms each change with TikTok', async () => {
    const page = await browser.newPage();
    try {
      await openChannel(page, { relation: '2', fallback: true });
      let reject = false;
      let finishFirst;
      const firstReply = new Promise(resolve => { finishFirst = resolve; });
      const actions = [];
      await page.route('**/api/commit/follow/user/?*', async route => {
        const request = route.request();
        const params = new URL(request.url()).searchParams;
        const type = params.get('type');
        actions.push([request.method(), params.get('user_id'), params.get('sec_user_id'),
          type, params.get('action_type'), request.headers()['tt-csrf-token']]);
        if (actions.length === 1) await firstReply;
        return route.fulfill({ json: reject ? { status_code: 1 } : { status_code: 0, follow_status: type === '1' ? 2 : 0 } });
      });

      const unfollow = page.getByRole('button', { name: 'Unfollow', exact: true });
      const follow = page.getByRole('button', { name: 'Follow', exact: true });
      await unfollow.waitFor();
      await page.keyboard.press('ArrowUp');
      await unfollow.and(page.locator('.focused')).waitFor();
      await page.keyboard.press('Enter');
      await unfollow.and(page.locator('[aria-busy="true"]')).waitFor();
      await page.keyboard.press('Enter');
      finishFirst();
      await follow.and(page.locator('.focused')).waitFor();

      reject = true;
      await page.keyboard.press('Enter');
      await page.locator('.toast.show').getByText("Couldn't update the follow status. Try again.").waitFor();
      assert.equal(await follow.textContent(), 'Follow');

      reject = false;
      await page.keyboard.press('Enter');
      await unfollow.waitFor();
      assert.deepEqual(actions, [
        ['POST', '123', 'creator-key', '0', '0', 'test-token'],
        ['POST', '123', 'creator-key', '1', '1', 'test-token'],
        ['POST', '123', 'creator-key', '1', '1', 'test-token'],
      ]);

      await page.keyboard.press('ArrowDown');
      await page.locator('.tile.focused').waitFor();
      await page.keyboard.press('Enter');
      await page.locator('.profile').waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => window.falconLean.back()), true);
      await unfollow.waitFor();
      await page.locator('.tile.focused').waitFor();
    } finally {
      await page.close();
    }
  });

  await t.test('a guest can reach Follow on an empty profile and sees how to sign in', async () => {
    const page = await browser.newPage();
    try {
      await openChannel(page, { signedIn: false, empty: true });
      await page.getByRole('button', { name: 'Follow', exact: true }).and(page.locator('.focused')).waitFor();
      await page.keyboard.press('Enter');
      await page.getByText('Press Menu to sign in to follow creators.', { exact: true }).waitFor();
    } finally {
      await page.close();
    }
  });

  await t.test('opens the native TikTok profile and refreshes the follow button on return', async () => {
    const page = await browser.newPage();
    try {
      await openChannel(page, { relation: 0 });
      const follow = page.getByRole('button', { name: 'Follow', exact: true });
      const native = page.getByRole('button', { name: 'View TikTok profile', exact: true });
      await follow.waitFor();
      await native.waitFor();
      await page.route('**/api/commit/follow/user/?*', route =>
        route.fulfill({ json: { status_code: 0, follow_status: 1 } }));
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('ArrowRight');
      await native.and(page.locator('.focused')).waitFor();
      await page.keyboard.press('ArrowLeft');
      await follow.and(page.locator('.focused')).waitFor();
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Unfollow', exact: true }).and(page.locator('.focused')).waitFor();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Enter');
      await page.waitForURL('**/@creator');
      await page.locator('.profile').waitFor({ state: 'hidden' });

      await page.route('**/api/user/detail/?*', route => route.fulfill({ json: {
        userInfo: { user: { ...author, relation: 0 } },
      } }));
      await page.evaluate(() => history.back());
      await page.waitForURL('**/foryou');
      await follow.waitFor();
      await native.and(page.locator('.focused')).waitFor();
      await page.keyboard.press('ArrowDown');
      await page.locator('.tile.focused').waitFor();
    } finally {
      await page.close();
    }
  });

  for (const [source, options, expected] of [
    ['the feed', { feedRelation: 0 }, 'Follow'],
    ['the feed', { feedRelation: 2 }, 'Unfollow'],
    ['an exact creator match in user search', { searchStatus: 1 }, 'Unfollow'],
    ['an exact creator match in user search', { searchStatus: 0 }, 'Follow'],
  ]) await t.test(`shows only ${expected} using ${source} when the profile leaves out the status`, async () => {
    const page = await browser.newPage();
    try {
      await openChannel(page, { relation: null, profileUnavailable: true, ...options });
      const action = page.getByRole('button', { name: expected, exact: true });
      await action.waitFor();
      assert.deepEqual(await page.getByRole('button', { name: /^(Follow|Unfollow)$/ }).allTextContents(), [expected]);
      await page.keyboard.press('ArrowUp');
      await action.and(page.locator('.focused')).waitFor();
    } finally {
      await page.close();
    }
  });

  await t.test('retries an unavailable status without offering a follow action or leaving the profile', async () => {
    const page = await browser.newPage();
    try {
      await openChannel(page, { relation: null, profileUnavailable: true });
      const retry = page.getByRole('button', { name: 'Retry follow status', exact: true });
      await retry.waitFor();
      assert.equal(await page.getByRole('button', { name: /^(Follow|Unfollow)$/ }).count(), 0);
      await page.route('**/api/search/user/full/?*', route => route.fulfill({ json: { status_code: 0,
        user_list: [{ user_info: { unique_id: author.uniqueId, uid: author.id, follow_status: 1 } }],
      } }));
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Unfollow', exact: true }).and(page.locator('.focused')).waitFor();
      assert.equal(page.url(), 'https://tiktok.test/foryou');
    } finally {
      await page.close();
    }
  });

  await t.test('the viewer has no Follow button on their own profile and can still play a video', async () => {
    const page = await browser.newPage();
    try {
      await openChannel(page, { own: true });
      assert.equal(await page.getByRole('button', { name: 'Follow', exact: true }).count(), 0);
      await page.keyboard.press('ArrowUp');
      await page.getByRole('button', { name: 'View TikTok profile', exact: true }).and(page.locator('.focused')).waitFor();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await page.locator('.profile').waitFor({ state: 'hidden' });
    } finally {
      await page.close();
    }
  });
});
