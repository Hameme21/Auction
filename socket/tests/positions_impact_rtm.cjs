const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');

const dataFile = path.join(os.tmpdir(), `auction-pir-test-${process.pid}.json`);
const url = 'http://127.0.0.1:3109';
let server, browser;
const clients = [];

function event(client, name) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out: ' + name)), 8000);
    client.once(name, d => {
      clearTimeout(timer);
      resolve(d);
    });
  });
}

async function connect() {
  const client = io(url, { transports: ['websocket'], forceNew: true });
  clients.push(client);
  await event(client, 'connect');
  return client;
}

async function start() {
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: '3109',
      AUCTION_DATA_FILE: dataFile,
      FIREBASE_SERVICE_ACCOUNT: '',
      FIREBASE_PROJECT_ID: '',
      GOOGLE_APPLICATION_CREDENTIALS: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', chunk => {
      if (chunk.toString().includes('Running on')) resolve();
    });
    server.on('exit', code => reject(new Error('Server exit ' + code)));
  });
}

async function stop() {
  if (server) {
    const done = once(server, 'exit');
    server.kill();
    await done;
    server = null;
  }
}

(async () => {
  await start();

  // Verify security headers
  const res = await fetch(url + '/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(res.headers.get('x-powered-by'), null);

  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const adminPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const teamAPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const teamBPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const pageErrors = [];
  for (const p of [adminPage, teamAPage, teamBPage]) {
    p.on('pageerror', e => pageErrors.push(e.stack));
  }

  // Create tournament room via UI
  await adminPage.goto(url);
  await adminPage.waitForSelector('.room-empty');
  await adminPage.getByRole('button', { name: '+ Create auction room', exact: true }).click();
  await adminPage.locator('#roomName').fill('Positions Impact RTM League');
  await adminPage.locator('#roomAdminPassword').fill('admin-pass-2026');
  await adminPage.getByRole('button', { name: 'Create room & set up tournament' }).click();
  await adminPage.waitForSelector('#appContainer:not(.hidden)');

  const session = await adminPage.evaluate(() => JSON.parse(localStorage.getItem('auctioncmd.session.v1')));
  const roomId = session.username;

  // Configure two teams via admin socket
  const adminSock = await connect();
  let p = event(adminSock, 'manager:logged_in');
  adminSock.emit('manager:login', { username: roomId, password: 'admin-pass-2026' });
  await p;

  p = event(adminSock, 'state:updated');
  adminSock.emit('admin:updateConfig', {
    teams: [
      { id: 'ALPHA', name: 'Alpha FC', password: 'alpha-pass', purse: 500 },
      { id: 'BRAVO', name: 'Bravo United', password: 'bravo-pass', purse: 500 }
    ]
  });
  await p;

  // Admin adds player with multiple positions in UI (including XSS / quote edge cases)
  await adminPage.evaluate(() => showSection('sectionPlayerDatabase'));
  await adminPage.locator('#playersList-CAT_BAT').waitFor();
  await adminPage.locator('button[onclick="openPlayerEdit(\'CAT_BAT\')"]').click();
  await adminPage.waitForSelector('#playerEditOverlay:not(.hidden)');

  await adminPage.locator('#playerEditName').fill("O'Connor <img src=x onerror=\"window.__xss=1\">");
  await adminPage.locator('#playerEditPositionInput').fill('Striker');
  await adminPage.locator('#btnAddPlayerPosition').click();
  await adminPage.locator('#playerEditPositionInput').fill('Left Wing, CAM');
  await adminPage.locator('#playerEditPositionInput').press('Enter');
  await adminPage.locator('#playerEditPositionInput').fill('striker'); // duplicate case-insensitive

  const chips = await adminPage.locator('#playerEditPositionsList .position-chip').count();
  assert.equal(chips, 3);

  p = event(adminSock, 'state:updated');
  await adminPage.getByRole('button', { name: 'Save Player', exact: true }).click();
  const savedState = await p;
  const savedPlayer = savedState.playersSnapshot.CAT_BAT[0];
  assert.deepEqual(savedPlayer.positions, ['Striker', 'Left Wing', 'CAM']);

  // Edit player to remove one position and add another
  await adminPage.locator('.player-tile button[title="Edit"]').first().click();
  await adminPage.waitForSelector('#playerEditOverlay:not(.hidden)');
  await adminPage.locator('#playerEditPositionsList .position-chip button').nth(1).click(); // remove Left Wing
  await adminPage.locator('#playerEditPositionInput').fill('Center Forward');
  p = event(adminSock, 'state:updated');
  await adminPage.getByRole('button', { name: 'Save Player', exact: true }).click();
  const editedState = await p;
  assert.deepEqual(editedState.playersSnapshot.CAT_BAT[0].positions, ['Striker', 'CAM', 'Center Forward']);

  // Also add a second player without positions
  await adminPage.locator('button[onclick="openPlayerEdit(\'CAT_BAT\')"]').click();
  await adminPage.locator('#playerEditName').fill('Plain Player');
  p = event(adminSock, 'state:updated');
  await adminPage.getByRole('button', { name: 'Save Player', exact: true }).click();
  await p;

  // Verify tiles show positions, human figure fallback (no external stock photo), and no XSS executed
  assert.equal(await adminPage.evaluate(() => window.__xss), undefined);
  const tileImgSrc = await adminPage.locator('.player-tile img').first().getAttribute('src');
  assert.match(tileImgSrc, /^data:image\/svg\+xml/);
  const tilePills = await adminPage.locator('.player-tile').first().locator('.player-position-pill').allTextContents();
  assert.deepEqual(tilePills.map(s => s.toUpperCase()), ['STRIKER', 'CAM', 'CENTER FORWARD']);

  // Log in Team A and Team B via browser
  for (const [tp, tid, pass] of [[teamAPage, 'ALPHA', 'alpha-pass'], [teamBPage, 'BRAVO', 'bravo-pass']]) {
    await tp.goto(url);
    await tp.getByRole('heading', { name: 'Positions Impact RTM League' }).click();
    await tp.locator('[data-login-role="team"]').click();
    await tp.locator('#participantConnectBtn').click();
    await tp.locator('#loginTeamId').selectOption(tid);
    await tp.locator('#loginPass').fill(pass);
    await tp.getByRole('button', { name: 'Enter auction room' }).click();
    await tp.waitForSelector('#appContainer:not(.hidden)');
    await tp.evaluate(() => showSection('sectionLiveAuction'));
  }

  // Case 1: Impact bonus NOT set (0), NO RTM tagged -> NEITHER team sees Impact or RTM buttons!
  const playerName = editedState.playersSnapshot.CAT_BAT[0].name;
  let popA = teamAPage.waitForSelector('#auctionPlayerPopup:not(.hidden)');
  let popB = teamBPage.waitForSelector('#auctionPlayerPopup:not(.hidden)');
  adminSock.emit('admin:select_player', { category: 'CAT_BAT', name: playerName, base: 50, currentPrice: 50 });
  await Promise.all([popA, popB]);

  // Verify live popup displays all 3 positions and human figure fallback image
  const popupImgSrc = await teamAPage.locator('#popupImg').getAttribute('src');
  assert.match(popupImgSrc, /^data:image\/svg\+xml/);
  assert.equal(await teamAPage.evaluate(() => document.getElementById('popupImg').complete && document.getElementById('popupImg').naturalWidth > 0), true);
  const popupPillsA = await teamAPage.locator('#popupPositions .live-position-pill').allTextContents();
  assert.deepEqual(popupPillsA.map(s => s.toUpperCase()), ['STRIKER', 'CAM', 'CENTER FORWARD']);

  assert.equal(await teamAPage.locator('#btnPopupImpact').isVisible(), false);
  assert.equal(await teamAPage.locator('#btnTeamRTM').isVisible(), false);
  assert.equal(await teamAPage.locator('#teamSecondaryActionRow').isVisible(), false);
  assert.equal(await teamBPage.locator('#btnPopupImpact').isVisible(), false);
  assert.equal(await teamBPage.locator('#btnTeamRTM').isVisible(), false);
  assert.equal(await teamBPage.locator('#teamSecondaryActionRow').isVisible(), false);

  // Server also blocks activating impact when bonus is 0
  const teamASock = await connect();
  p = event(teamASock, 'auction:enter');
  teamASock.emit('team:login', { hostId: roomId, role: 'team', teamId: 'ALPHA', password: 'alpha-pass' });
  await p;
  p = event(teamASock, 'admin:toast');
  teamASock.emit('team:activateImpact', { teamId: 'ALPHA', category: 'CAT_BAT', playerName });
  const impactDeniedToast = await p;
  assert.match(impactDeniedToast.msg, /not enabled/i);

  // Case 2: Tag RTM for ALPHA on this player ONLY -> ALPHA sees RTM (single action), BRAVO still sees neither!
  p = event(adminSock, 'state:updated');
  adminSock.emit('admin:save_team_rtm', { teamId: 'ALPHA', selectedPlayers: [{ catId: 'CAT_BAT', name: playerName }] });
  await p;
  await teamAPage.waitForFunction(() => !document.getElementById('btnTeamRTM').classList.contains('hidden'));
  assert.equal(await teamAPage.locator('#btnTeamRTM').isVisible(), true);
  assert.equal(await teamAPage.locator('#btnPopupImpact').isVisible(), false);
  assert.equal(await teamAPage.locator('#teamSecondaryActionRow.is-single-action').isVisible(), true);
  assert.equal(await teamBPage.locator('#btnTeamRTM').isVisible(), false);
  assert.equal(await teamBPage.locator('#btnPopupImpact').isVisible(), false);

  // Verify BRAVO cannot lock ALPHA's impact via spoofed rtm:lockImpact
  const teamBSock = await connect();
  p = event(teamBSock, 'auction:enter');
  teamBSock.emit('team:login', { hostId: roomId, role: 'team', teamId: 'BRAVO', password: 'bravo-pass' });
  await p;
  teamBSock.emit('rtm:lockImpact', { category: 'CAT_BAT', name: playerName, rtmTeamId: 'ALPHA' });
  await new Promise(r => setTimeout(r, 200));

  // Case 3: Admin sets Impact Bonus = 100 -> both ALPHA (sees RTM + Impact) and BRAVO (sees Impact only) update live!
  await adminPage.evaluate(() => showSection('sectionTeamConfig'));
  await adminPage.locator('#configImpact').fill('100');
  p = event(adminSock, 'state:updated');
  await adminPage.locator('#sectionTeamConfig button', { hasText: 'Save' }).click();
  await p;

  await teamAPage.waitForFunction(() => !document.getElementById('btnPopupImpact').classList.contains('hidden'));
  assert.equal(await teamAPage.locator('#btnPopupImpact').isVisible(), true);
  assert.equal(await teamAPage.locator('#btnTeamRTM').isVisible(), true);
  assert.equal(await teamAPage.locator('#teamSecondaryActionRow.is-single-action').count(), 0);

  assert.equal(await teamBPage.locator('#btnPopupImpact').isVisible(), true);
  assert.equal(await teamBPage.locator('#btnTeamRTM').isVisible(), false);
  assert.equal(await teamBPage.locator('#teamSecondaryActionRow.is-single-action').isVisible(), true);

  // Check BRAVO's spoof didn't lock ALPHA's impact button
  assert.equal(await teamAPage.locator('#btnPopupImpact').isDisabled(), false);

  // Case 4: Admin switches to Plain Player (no positions, no RTM) and clears Impact Bonus (empty -> 0)
  await adminPage.locator('#configImpact').fill('');
  p = event(adminSock, 'state:updated');
  await adminPage.locator('#sectionTeamConfig button', { hasText: 'Save' }).click();
  await p;

  adminSock.emit('admin:select_player', { category: 'CAT_BAT', name: 'Plain Player', base: 50, currentPrice: 50 });
  await teamAPage.waitForFunction(() => document.getElementById('popupName').textContent === 'Plain Player');
  assert.equal(await teamAPage.locator('#popupPositions').isVisible(), false);
  assert.equal(await teamAPage.locator('#btnPopupImpact').isVisible(), false);
  assert.equal(await teamAPage.locator('#btnTeamRTM').isVisible(), false);
  assert.equal(await teamBPage.locator('#btnPopupImpact').isVisible(), false);
  assert.equal(await teamBPage.locator('#btnTeamRTM').isVisible(), false);

  // Case 5: Admin increase/decrease bid via UI stepper buttons (including >= 1000 prices and active timer)
  p = event(adminSock, 'state:updated');
  adminSock.emit('admin:updateConfig', {
    categories: [
      { id: 'CAT_BAT', name: 'Batsmen', base: 1000, increment: 250 },
      { id: 'CAT_BOWL', name: 'Fast Bowlers', base: 50, increment: 10 },
      { id: 'CAT_ALL', name: 'All-Rounders', base: 70, increment: 10 },
      { id: 'CAT_WK', name: 'Wicket Keepers', base: 40, increment: 10 }
    ]
  });
  await p;

  adminSock.emit('admin:select_player', { category: 'CAT_BAT', name: 'Plain Player', base: 1000, currentPrice: 1000 });
  await adminPage.evaluate(() => showSection('sectionLiveAuction'));
  await adminPage.waitForFunction(() => document.getElementById('popupName').textContent === 'Plain Player' && !document.getElementById('livePlayerBody').classList.contains('is-preparing-player'));
  await teamAPage.waitForFunction(() => document.getElementById('popupPrice').textContent === '1000');

  // Click + before starting bidding
  await adminPage.locator('#adminBidControls .bid-step-up').click();
  await adminPage.waitForFunction(() => document.getElementById('popupPrice').textContent === '1250');
  await teamAPage.waitForFunction(() => document.getElementById('popupPrice').textContent === '1250');
  await adminPage.waitForFunction(() => document.getElementById('bidAnnouncement').textContent.includes('1250'));

  // Start live timer, wait >1s for timer:sync tick, then click + and -
  await adminPage.locator('#btnStartBidding').click();
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(await adminPage.locator('#popupPrice').textContent(), '1250');
  assert.notEqual(await adminPage.locator('#viewerPrice').textContent(), 'NaN');

  await adminPage.locator('#adminBidControls .bid-step-up').click();
  await adminPage.waitForFunction(() => document.getElementById('popupPrice').textContent === '1500');
  await teamAPage.waitForFunction(() => document.getElementById('popupPrice').textContent === '1500');

  await adminPage.locator('#adminBidControls .bid-step-down').click();
  await adminPage.waitForFunction(() => document.getElementById('popupPrice').textContent === '1250');
  await teamAPage.waitForFunction(() => document.getElementById('popupPrice').textContent === '1250');

  await adminPage.locator('#adminBidControls .bid-step-down').click();
  await adminPage.waitForFunction(() => document.getElementById('popupPrice').textContent === '1000');

  // Decreasing at base should not go below 1000
  await adminPage.locator('#adminBidControls .bid-step-down').click();
  await new Promise(r => setTimeout(r, 300));
  assert.equal(await adminPage.locator('#popupPrice').textContent(), '1000');

  assert.deepEqual(pageErrors, []);
  console.log('PASS: multiple player positions, optional impact/RTM buttons, admin bid +/- (>=1000 & active timer), security headers, XSS escaping, and authorization.');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
}).finally(async () => {
  for (const c of clients) c.disconnect();
  if (browser) await browser.close();
  await stop();
  if (fs.existsSync(dataFile)) fs.unlinkSync(dataFile);
});
