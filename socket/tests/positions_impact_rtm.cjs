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

  // Verify room + players + positions survive a full server restart
  for (const c of clients) c.disconnect();
  clients.length = 0;
  await stop();
  await start();

  const healthAfterRestart = await (await fetch(url + '/api/health')).json();
  assert.equal(healthAfterRestart.persistenceReady, true);
  assert.equal(healthAfterRestart.roomsCount >= 1, true);

  const restoredAdmin = await connect();
  p = event(restoredAdmin, 'rooms:list');
  restoredAdmin.emit('rooms:list');
  const listedRooms = await p;
  assert.equal(listedRooms.some(r => r.id === roomId && r.name === 'Positions Impact RTM League'), true);

  p = event(restoredAdmin, 'manager:logged_in');
  restoredAdmin.emit('manager:login', { username: roomId, password: 'admin-pass-2026' });
  const restoredAuth = await p;
  assert.deepEqual(restoredAuth.state.playersSnapshot.CAT_BAT[0].positions, ['Striker', 'CAM', 'Center Forward']);

  // Case 6: Football room (UI room creation, 4 fixed positions, per-team position limits, multi-category acquisition)
  const fbAdminCtx = await browser.newContext();
  const fbAdminPage = await fbAdminCtx.newPage();
  fbAdminPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await fbAdminPage.goto(url);
  await fbAdminPage.getByRole('button', { name: '+ Create auction room', exact: true }).click();
  await fbAdminPage.locator('#createRoomForm .sport-option-btn[data-sport="football"]').click();
  await fbAdminPage.locator('#roomName').fill('Super Football Cup');
  await fbAdminPage.locator('#roomAdminPassword').fill('fb-pass-2026');
  await fbAdminPage.getByRole('button', { name: 'Create room & set up tournament' }).click();
  await fbAdminPage.waitForSelector('#appContainer:not(.hidden)');
  assert.equal((await fbAdminPage.locator('#tournamentHeading').textContent()).includes('Football'), true);

  const fbSession = await fbAdminPage.evaluate(() => JSON.parse(localStorage.getItem('auctioncmd.session.v1')));
  const fbRoomId = fbSession.username;
  const fbAdmin = await connect();
  p = event(fbAdmin, 'manager:logged_in');
  fbAdmin.emit('manager:login', { username: fbRoomId, password: 'fb-pass-2026' });
  const fbAuth = await p;
  assert.equal(fbAuth.state.sport, 'football');

  p = event(fbAdmin, 'state:updated');
  fbAdmin.emit('admin:updateConfig', {
    teams: [
      { id: 'ALPH', name: 'Alpha FC', password: 'alpha', purse: 500, captainName: 'Capt A', positionLimits: { Forward: 2, Midfield: 2, Defense: 2, 'Goal Keeper': 1 } },
      { id: 'BETA', name: 'Beta FC', password: 'beta', purse: 500, captainName: 'Capt B', positionLimits: { Forward: 2, Midfield: 2, Defense: 2, 'Goal Keeper': 2 } }
    ],
    categories: [{ id: 'TIER_1', name: 'TIER_1', base: 50, increment: 10 }]
  });
  await p;

  // Verify Team Config shows Football quota bar + per-team Goal Keeper limit
  await fbAdminPage.evaluate(() => showSection('sectionTeamConfig'));
  await fbAdminPage.waitForFunction(() => !document.getElementById('footballDefaultQuotaBar').classList.contains('hidden'));
  assert.equal(await fbAdminPage.locator('.team-config-card .t-limit-gk').first().inputValue(), '1');

  // Test "Apply to All Teams" bar updates every team card input and syncs to state
  await fbAdminPage.locator('#defaultQuotaForward').fill('3');
  await fbAdminPage.locator('#defaultQuotaMidfield').fill('4');
  await fbAdminPage.locator('#defaultQuotaDefense').fill('3');
  await fbAdminPage.locator('#defaultQuotaGK').fill('1');
  p = event(fbAdmin, 'state:updated');
  await fbAdminPage.locator('#footballDefaultQuotaBar button', { hasText: 'Apply to All Teams' }).click();
  const afterApplyAll = await p;
  assert.equal(await fbAdminPage.locator('.team-config-card .t-limit-forward').nth(0).inputValue(), '3');
  assert.equal(await fbAdminPage.locator('.team-config-card .t-limit-forward').nth(1).inputValue(), '3');
  assert.equal(await fbAdminPage.locator('.team-config-card .t-limit-midfield').nth(1).inputValue(), '4');
  assert.equal(await fbAdminPage.locator('.team-config-card .t-limit-defense').nth(0).inputValue(), '3');
  assert.equal(await fbAdminPage.locator('.team-config-card .t-limit-gk').nth(1).inputValue(), '1');
  assert.deepEqual(afterApplyAll.teams.find(t => t.id === 'BETA').positionLimits, { Forward: 3, Midfield: 4, Defense: 3, 'Goal Keeper': 1 });

  // Customize Beta FC Goal Keeper back to 2 and Sync Team DB
  await fbAdminPage.locator('.team-config-card .t-limit-gk').nth(1).fill('2');
  p = event(fbAdmin, 'state:updated');
  await fbAdminPage.locator('#btnSaveTeams').click();
  const afterCustomSync = await p;
  assert.equal(afterCustomSync.teams.find(t => t.id === 'ALPH').positionLimits['Goal Keeper'], 1);
  assert.equal(afterCustomSync.teams.find(t => t.id === 'BETA').positionLimits['Goal Keeper'], 2);

  // Verify Player Edit opens 4 Football position buttons instead of free-text input
  await fbAdminPage.evaluate(() => showSection('sectionPlayerDatabase'));
  await fbAdminPage.evaluate(() => openPlayerEdit('TIER_1'));
  await fbAdminPage.waitForFunction(() => !document.getElementById('footballPositionPicker').classList.contains('hidden'));
  assert.equal(await fbAdminPage.locator('#writtenPositionPicker').evaluate(el => el.classList.contains('hidden')), true);
  assert.equal(await fbAdminPage.locator('#footballPositionPicker .football-pos-btn').count(), 4);
  await fbAdminPage.locator('#playerEditName').fill('Alex Multi');
  await fbAdminPage.locator('#footballPositionPicker .football-pos-btn[data-fpos="Forward"]').click();
  await fbAdminPage.locator('#footballPositionPicker .football-pos-btn[data-fpos="Midfield"]').click();
  p = event(fbAdmin, 'state:updated');
  await fbAdminPage.locator('#playerEditOverlay button.green').click();
  const fbSnapSave = await p;
  const savedMulti = fbSnapSave.playersSnapshot.TIER_1.find(x => x.name === 'Alex Multi');
  assert.deepEqual(savedMulti.positions, ['Forward', 'Midfield']);

  // Add remaining Football players via socket
  p = event(fbAdmin, 'state:updated');
  fbAdmin.emit('players:save', {
    category: 'TIER_1',
    players: [
      savedMulti,
      { name: 'Keeper One', price: 50, positions: ['Goal Keeper'] },
      { name: 'Keeper Two', price: 50, positions: ['Goal Keeper'] },
      { name: 'Striker Two', price: 50, positions: ['Forward'] }
    ]
  });
  await p;

  const fbAlphaSock = await connect();
  p = event(fbAlphaSock, 'auction:enter');
  fbAlphaSock.emit('team:login', { hostId: fbRoomId, role: 'team', teamId: 'ALPH', password: 'alpha' });
  await p;
  const fbBetaSock = await connect();
  p = event(fbBetaSock, 'auction:enter');
  fbBetaSock.emit('team:login', { hostId: fbRoomId, role: 'team', teamId: 'BETA', password: 'beta' });
  await p;

  const fbAlphaCtx = await browser.newContext();
  const fbAlphaPage = await fbAlphaCtx.newPage();
  fbAlphaPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await fbAlphaPage.goto(url);
  await fbAlphaPage.getByRole('heading', { name: 'Super Football Cup' }).click();
  await fbAlphaPage.locator('[data-login-role="team"]').click();
  await fbAlphaPage.locator('#participantConnectBtn').click();
  await fbAlphaPage.locator('#loginTeamId').selectOption('ALPH');
  await fbAlphaPage.locator('#loginPass').fill('alpha');
  await fbAlphaPage.getByRole('button', { name: 'Enter auction room' }).click();
  await fbAlphaPage.waitForSelector('#appContainer:not(.hidden)');
  await fbAlphaPage.evaluate(() => showSection('sectionLiveAuction'));

  // Sell Keeper One to Alpha FC (Goal Keeper limit = 1)
  p = event(fbAdmin, 'popup:open');
  fbAdmin.emit('admin:select_player', { category: 'TIER_1', name: 'Keeper One', base: 50, currentPrice: 50 });
  await p;
  fbAdmin.emit('admin:start_bidding');
  p = event(fbAdmin, 'player:bid');
  fbAlphaSock.emit('player:bid', { category: 'TIER_1', name: 'Keeper One', price: 50, teamId: 'ALPH' });
  await p;
  p = event(fbAdmin, 'player:sold');
  fbAdmin.emit('player:sold', { category: 'TIER_1', name: 'Keeper One', price: 50, teamId: 'ALPH' });
  await p;

  // Now put Keeper Two up: Alpha FC must be blocked from bidding (Goal Keeper 1/1), Beta FC allowed!
  p = event(fbAdmin, 'popup:open');
  fbAdmin.emit('admin:select_player', { category: 'TIER_1', name: 'Keeper Two', base: 50, currentPrice: 50 });
  await p;
  fbAdmin.emit('admin:start_bidding');
  await fbAlphaPage.waitForFunction(() => document.getElementById('popupName').textContent === 'Keeper Two' && document.getElementById('btnTeamBid').disabled === true);
  p = event(fbAlphaSock, 'admin:toast');
  fbAlphaSock.emit('player:bid', { category: 'TIER_1', name: 'Keeper Two', price: 50, teamId: 'ALPH' });
  const gkToast = await p;
  assert.equal(gkToast.msg.includes('Goal Keeper'), true);

  p = event(fbAdmin, 'player:bid');
  fbBetaSock.emit('player:bid', { category: 'TIER_1', name: 'Keeper Two', price: 50, teamId: 'BETA' });
  await p;
  p = event(fbAdmin, 'player:sold');
  fbAdmin.emit('player:sold', { category: 'TIER_1', name: 'Keeper Two', price: 50, teamId: 'BETA' });
  await p;

  // Multi-player per tier category + multi-position Alex Multi & Striker Two both acquired by Alpha FC
  fbAdmin.emit('admin:select_player', { category: 'TIER_1', name: 'Alex Multi', base: 50, currentPrice: 50 });
  await event(fbAdmin, 'popup:open');
  p = event(fbAdmin, 'player:sold');
  fbAdmin.emit('player:sold', { category: 'TIER_1', name: 'Alex Multi', price: 50, teamId: 'ALPH' });
  await p;

  fbAdmin.emit('admin:select_player', { category: 'TIER_1', name: 'Striker Two', base: 50, currentPrice: 50 });
  await event(fbAdmin, 'popup:open');
  p = event(fbAdmin, 'player:sold');
  fbAdmin.emit('player:sold', { category: 'TIER_1', name: 'Striker Two', price: 50, teamId: 'ALPH' });
  const soldMultiTier = await p;
  const alphaUpdated = soldMultiTier.teams.find(t => t.id === 'ALPH');
  assert.deepEqual(alphaUpdated.purchases.TIER_1, ['Keeper One', 'Alex Multi', 'Striker Two']);

  // Case 7: Badminton room (UI room creation, Team Lottery + 1st-to-last Captain Picks + Turn Enforcement + Persistence)
  const bmAdminCtx = await browser.newContext();
  const bmAdminPage = await bmAdminCtx.newPage();
  bmAdminPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await bmAdminPage.goto(url);
  await bmAdminPage.getByRole('button', { name: '+ Create auction room', exact: true }).click();
  await bmAdminPage.locator('#createRoomForm .sport-option-btn[data-sport="badminton"]').click();
  await bmAdminPage.locator('#roomName').fill('Smash Open');
  await bmAdminPage.locator('#roomAdminPassword').fill('bm-pass-2026');
  await bmAdminPage.getByRole('button', { name: 'Create room & set up tournament' }).click();
  await bmAdminPage.waitForSelector('#appContainer:not(.hidden)');
  assert.equal((await bmAdminPage.locator('#tournamentHeading').textContent()).includes('Badminton'), true);

  const bmSession = await bmAdminPage.evaluate(() => JSON.parse(localStorage.getItem('auctioncmd.session.v1')));
  const bmRoomId = bmSession.username;
  const bmAdmin = await connect();
  p = event(bmAdmin, 'manager:logged_in');
  bmAdmin.emit('manager:login', { username: bmRoomId, password: 'bm-pass-2026' });
  const bmAuth = await p;
  assert.equal(bmAuth.state.sport, 'badminton');

  p = event(bmAdmin, 'state:updated');
  bmAdmin.emit('admin:updateConfig', {
    teams: [
      { id: 'SK', name: 'Shuttle Kings', password: 'sk', purse: 0, captainName: 'Rafi' },
      { id: 'SQ', name: 'Smash Queens', password: 'sq', purse: 0, captainName: 'Nadia' }
    ],
    categories: [{ id: 'OPEN', name: 'OPEN', base: 0, increment: 0 }]
  });
  await p;

  p = event(bmAdmin, 'state:updated');
  bmAdmin.emit('players:save', {
    category: 'OPEN',
    players: [
      { name: 'Shuttle Ace', price: 0, positions: ['Singles'] },
      { name: 'Net Ninja', price: 0, positions: ['Doubles'] },
      { name: 'Drop Master', price: 0, positions: ['Mixed'] }
    ]
  });
  await p;

  await bmAdminPage.evaluate(() => showSection('sectionLiveAuction'));
  await bmAdminPage.waitForFunction(() => !document.getElementById('badmintonDraftPanel').classList.contains('hidden'));
  assert.equal((await bmAdminPage.locator('#badmintonDraftPanel').textContent()).includes('Awaiting Team Lottery'), true);

  // Admin runs Team Lottery from UI
  p = event(bmAdmin, 'state:updated');
  await bmAdminPage.locator('#badmintonDraftPanel button', { hasText: 'Run Team Lottery' }).click();
  const afterLottery = await p;
  assert.equal(afterLottery.badmintonDraft.phase, 'picking');
  assert.equal(afterLottery.badmintonDraft.order.length, 2);
  const firstId = afterLottery.badmintonDraft.order[0];
  const secondId = afterLottery.badmintonDraft.order[1];
  const creds = { SK: 'sk', SQ: 'sq' };

  const bmFirstSock = await connect();
  await (async () => { const ep = event(bmFirstSock, 'auction:enter'); bmFirstSock.emit('team:login', { hostId: bmRoomId, role: 'team', teamId: firstId, password: creds[firstId] }); await ep; })();
  const bmSecondSock = await connect();
  await (async () => { const ep = event(bmSecondSock, 'auction:enter'); bmSecondSock.emit('team:login', { hostId: bmRoomId, role: 'team', teamId: secondId, password: creds[secondId] }); await ep; })();

  // Second team in lottery order cannot pick before 1st team picks
  p = event(bmSecondSock, 'admin:toast');
  bmSecondSock.emit('badminton:pick_player', { category: 'OPEN', name: 'Shuttle Ace' });
  const turnBlock = await p;
  assert.equal(turnBlock.msg.includes('Wait for your turn'), true);

  // Log first team captain into Playwright page and pick #1 from Live Draft button
  const bmFirstCtx = await browser.newContext();
  const bmFirstPage = await bmFirstCtx.newPage();
  bmFirstPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await bmFirstPage.goto(url);
  await bmFirstPage.getByRole('heading', { name: 'Smash Open' }).click();
  await bmFirstPage.locator('[data-login-role="team"]').click();
  await bmFirstPage.locator('#participantConnectBtn').click();
  await bmFirstPage.locator('#loginTeamId').selectOption(firstId);
  await bmFirstPage.locator('#loginPass').fill(creds[firstId]);
  await bmFirstPage.getByRole('button', { name: 'Enter auction room' }).click();
  await bmFirstPage.waitForSelector('#appContainer:not(.hidden)');
  await bmFirstPage.evaluate(() => showSection('sectionLiveAuction'));
  await bmFirstPage.waitForFunction(() => document.querySelectorAll('#badmintonDraftPanel .draft-pick-btn:not(:disabled)').length === 3);

  p = event(bmAdmin, 'badminton:picked');
  await bmFirstPage.locator('#badmintonDraftPanel .draft-pick-btn').first().click();
  const pick1 = await p;
  assert.equal(pick1.teamId, firstId);
  assert.equal(pick1.pickNumber, 1);

  // Now 2nd captain picks
  p = event(bmAdmin, 'badminton:picked');
  bmSecondSock.emit('badminton:pick_player', { category: 'OPEN', name: 'Net Ninja' });
  const pick2 = await p;
  assert.equal(pick2.teamId, secondId);
  assert.equal(pick2.pickNumber, 2);

  // Wraps to Round 2 -> 1st captain picks last player -> draft completes
  p = event(bmAdmin, 'badminton:picked');
  bmFirstSock.emit('badminton:pick_player', { category: 'OPEN', name: 'Drop Master' });
  const pick3 = await p;
  assert.equal(pick3.teamId, firstId);
  assert.equal(pick3.phase, 'completed');

  // Verify Football & Badminton rooms persist across server restart
  for (const c of clients) c.disconnect();
  clients.length = 0;
  await stop();
  await start();

  const verifySock = await connect();
  p = event(verifySock, 'manager:logged_in');
  verifySock.emit('manager:login', { username: fbRoomId, password: 'fb-pass-2026' });
  const fbRestored = await p;
  assert.equal(fbRestored.state.sport, 'football');
  assert.equal(fbRestored.state.teams.find(t => t.id === 'ALPH').positionLimits['Goal Keeper'], 1);
  assert.deepEqual(fbRestored.state.teams.find(t => t.id === 'ALPH').purchases.TIER_1, ['Keeper One', 'Alex Multi', 'Striker Two']);

  p = event(verifySock, 'manager:logged_in');
  verifySock.emit('manager:login', { username: bmRoomId, password: 'bm-pass-2026' });
  const bmRestored = await p;
  assert.equal(bmRestored.state.sport, 'badminton');
  assert.equal(bmRestored.state.badmintonDraft.phase, 'completed');
  assert.equal(bmRestored.state.badmintonDraft.picks.length, 3);

  assert.deepEqual(pageErrors, []);
  console.log('PASS: Cricket, Football (4 fixed positions + team quotas), Badminton (lottery + 1st-to-last captain picks), optional impact/RTM buttons, admin bid +/- (>=1000 & active timer), restart persistence, security headers, XSS escaping, and authorization.');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
}).finally(async () => {
  for (const c of clients) c.disconnect();
  if (browser) await browser.close();
  await stop();
  if (fs.existsSync(dataFile)) fs.unlinkSync(dataFile);
});
