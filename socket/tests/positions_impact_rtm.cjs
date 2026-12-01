const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');

function buildTestXlsxBuffer(sheets) {
  const xmlEsc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const colName = idx => {
    let s = '', n = idx + 1;
    while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
    return s;
  };
  const shared = [];
  const sharedMap = new Map();
  const strIdx = val => {
    const key = String(val);
    if (!sharedMap.has(key)) { sharedMap.set(key, shared.length); shared.push(key); }
    return sharedMap.get(key);
  };

  const entries = [];
  entries.push({
    name: '[Content_Types].xml',
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`)
  });
  const sheetRefs = sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('');
  entries.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheetRefs}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`)
  });
  const sheetNodes = sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('');
  entries.push({
    name: 'xl/workbook.xml',
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetNodes}</sheets></workbook>`)
  });

  sheets.forEach((sheet, idx) => {
    const rowXml = sheet.rows.map((row, rIdx) => {
      const cells = row.map((val, cIdx) => `<c r="${colName(cIdx)}${rIdx + 1}" t="s"><v>${strIdx(val)}</v></c>`).join('');
      return `<row r="${rIdx + 1}">${cells}</row>`;
    }).join('');
    entries.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`)
    });
  });

  const siXml = shared.map(s => `<si><t>${xmlEsc(s)}</t></si>`).join('');
  entries.push({
    name: 'xl/sharedStrings.xml',
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${siXml}</sst>`)
  });

  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = zlib.deflateRawSync(entry.data);
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);
    localParts.push(lfh, compressed);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(entry.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);
    cdParts.push(cdh);
    offset += lfh.length + compressed.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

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

  // Case 8: Direct Excel (.xlsx + .csv) category-wise player import & per-category Team Add Limits (blank/0 = unlimited)
  const excelAdminCtx = await browser.newContext();
  const excelAdminPage = await excelAdminCtx.newPage();
  excelAdminPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await excelAdminPage.goto(url);
  await excelAdminPage.getByRole('button', { name: '+ Create auction room', exact: true }).click();
  await excelAdminPage.locator('#roomName').fill('Excel Import League');
  await excelAdminPage.locator('#roomAdminPassword').fill('excel-pass-2026');
  await excelAdminPage.getByRole('button', { name: 'Create room & set up tournament' }).click();
  await excelAdminPage.waitForSelector('#appContainer:not(.hidden)');

  const excelSession = await excelAdminPage.evaluate(() => JSON.parse(localStorage.getItem('auctioncmd.session.v1')));
  const excelRoomId = excelSession.username;
  const excelAdmin = await connect();
  p = event(excelAdmin, 'manager:logged_in');
  excelAdmin.emit('manager:login', { username: excelRoomId, password: 'excel-pass-2026' });
  await p;

  p = event(excelAdmin, 'state:updated');
  excelAdmin.emit('admin:updateConfig', {
    teams: [
      { id: 'T1', name: 'Tigers', password: 't1-pass', purse: 500 },
      { id: 'T2', name: 'Lions', password: 't2-pass', purse: 500 }
    ]
  });
  await p;

  await excelAdminPage.evaluate(() => showSection('sectionPlayerDatabase'));
  await excelAdminPage.waitForSelector('#excelPlayersFileInput');

  // Upload real multi-category .xlsx workbook via UI (including existing CAT_BAT/CAT_BOWL + auto-created PLATINUM)
  const xlsxBuf = buildTestXlsxBuffer([
    {
      name: 'PlayersPool',
      rows: [
        ['Category', 'Player Name', 'Positions'],
        ['CAT_BAT', 'Tamim Iqbal', 'Opener,Captain'],
        ['CAT_BAT', '=Shakib Formula', 'All-Rounder'],
        ['CAT_BOWL', 'Taskin Ahmed', 'Fast Bowler'],
        ['PLATINUM', 'Mahmudullah', 'Finisher']
      ]
    }
  ]);
  const xlsxPath = path.join(os.tmpdir(), `players-test-${process.pid}.xlsx`);
  fs.writeFileSync(xlsxPath, xlsxBuf);

  await excelAdminPage.locator('#excelPlayersFileInput').setInputFiles(xlsxPath);
  await Promise.all([
    excelAdminPage.waitForFunction(() => (STATE.playersSnapshot?.PLATINUM || []).some(x => x.name === 'Mahmudullah')),
    excelAdminPage.locator('#btnImportExcel').click()
  ]);
  const afterXlsxState = await excelAdminPage.evaluate(() => STATE);
  fs.unlinkSync(xlsxPath);

  assert.equal(afterXlsxState.playersSnapshot.CAT_BAT.some(x => x.name === 'Tamim Iqbal' && x.positions.includes('Opener')), true);
  assert.equal(afterXlsxState.playersSnapshot.CAT_BAT.some(x => x.name === 'Shakib Formula'), true);
  assert.equal(afterXlsxState.playersSnapshot.CAT_BOWL.some(x => x.name === 'Taskin Ahmed'), true);
  assert.equal(afterXlsxState.categories.some(c => c.id === 'PLATINUM'), true);
  assert.equal(afterXlsxState.playersSnapshot.PLATINUM.some(x => x.name === 'Mahmudullah'), true);

  // Per-category CSV import into CAT_WK
  const csvPath = path.join(os.tmpdir(), `wk-test-${process.pid}.csv`);
  fs.writeFileSync(csvPath, 'Mushfiqur Rahim\nLiton Das\n');
  await Promise.all([
    excelAdminPage.waitForFunction(() => (STATE.playersSnapshot?.CAT_WK || []).length === 2),
    excelAdminPage.locator('#playersList-CAT_WK').locator('..').locator('.cat-excel-input').setInputFiles(csvPath)
  ]);
  const afterCsvCat = await excelAdminPage.evaluate(() => STATE);
  fs.unlinkSync(csvPath);
  assert.deepEqual(afterCsvCat.playersSnapshot.CAT_WK.map(x => x.name), ['Mushfiqur Rahim', 'Liton Das']);

  // Admin sets Team Add Limit = 2 on CAT_BAT via Player DB card UI; CAT_BOWL stays blank (0 = unlimited)
  const batCard = excelAdminPage.locator('#playersList-CAT_BAT').locator('..');
  await batCard.locator('.cat-limit-input').fill('2');
  await Promise.all([
    excelAdminPage.waitForFunction(() => (STATE.categories.find(c => c.id === 'CAT_BAT')?.teamAddLimit || 0) === 2),
    batCard.locator('.cat-limit-save').click()
  ]);
  const afterLimitSave = await excelAdminPage.evaluate(() => STATE);
  assert.equal(afterLimitSave.categories.find(c => c.id === 'CAT_BAT').teamAddLimit, 2);
  assert.equal(afterLimitSave.categories.find(c => c.id === 'CAT_BOWL').teamAddLimit || 0, 0);

  // Team T1 & Team T2 connect
  const exT1Sock = await connect();
  p = event(exT1Sock, 'auction:enter');
  exT1Sock.emit('team:login', { hostId: excelRoomId, role: 'team', teamId: 'T1', password: 't1-pass' });
  await p;

  const exT2Sock = await connect();
  p = event(exT2Sock, 'auction:enter');
  exT2Sock.emit('team:login', { hostId: excelRoomId, role: 'team', teamId: 'T2', password: 't2-pass' });
  await p;

  // T1 adds 2 players to CAT_BAT -> succeeds
  p = event(exT1Sock, 'team:database_saved');
  exT1Sock.emit('team:submit_database', { category: 'CAT_BAT', names: ['T1 Player A', 'T1 Player B'] });
  const t1Save1 = await p;
  assert.equal(t1Save1.count, 2);

  // T1 tries adding a 3rd player to CAT_BAT via text submit -> blocked by limit 2
  p = event(exT1Sock, 'team:database_error');
  exT1Sock.emit('team:submit_database', { category: 'CAT_BAT', names: ['T1 Player C'] });
  const t1ErrText = await p;
  assert.match(t1ErrText, /limit reached/i);

  // T1 tries adding a 3rd player to CAT_BAT via Excel upload -> also blocked by limit 2
  p = event(exT1Sock, 'players:excel_error');
  exT1Sock.emit('players:import_excel', { fileName: 'extra.csv', data: Buffer.from('T1 Player C\n'), targetCategory: 'CAT_BAT' });
  const t1ErrXlsx = await p;
  assert.match(t1ErrXlsx.msg, /limit reached/i);

  // T2 still gets its own 2-player quota in CAT_BAT
  p = event(exT2Sock, 'team:database_saved');
  exT2Sock.emit('team:submit_database', { category: 'CAT_BAT', names: ['T2 Player A', 'T2 Player B'] });
  assert.equal((await p).count, 2);

  // CAT_BOWL has limit 0 (blank / no limit), so T1 can add 3 players there cleanly
  p = event(exT1Sock, 'team:database_saved');
  exT1Sock.emit('team:submit_database', { category: 'CAT_BOWL', names: ['T1 Bowl 1', 'T1 Bowl 2', 'T1 Bowl 3'] });
  assert.equal((await p).count, 3);

  // Clear CAT_BAT limit (0 / blank = no limit) -> T1 can now add another player!
  await batCard.locator('.cat-limit-input').fill('0');
  await Promise.all([
    excelAdminPage.waitForFunction(() => (STATE.categories.find(c => c.id === 'CAT_BAT')?.teamAddLimit || 0) === 0),
    batCard.locator('.cat-limit-save').click()
  ]);
  const afterClearLim = await excelAdminPage.evaluate(() => STATE);
  assert.equal(afterClearLim.categories.find(c => c.id === 'CAT_BAT').teamAddLimit, 0);

  p = event(exT1Sock, 'team:database_saved');
  exT1Sock.emit('team:submit_database', { category: 'CAT_BAT', names: ['T1 Player C'] });
  assert.equal((await p).count, 1);

  // Case 9: Dual Live Bidding Lotteries in Admin Panel (1. Whole Database Lottery, 2. Category-Wise Lottery)
  await excelAdminPage.evaluate(() => showSection('sectionLiveAuction'));
  await excelAdminPage.waitForSelector('#lotteryCardGlobal');
  await excelAdminPage.waitForSelector('#lotteryCardCategory');
  assert.equal(await excelAdminPage.locator('#lotteryCardGlobal').isVisible(), true);
  assert.equal(await excelAdminPage.locator('#lotteryCardCategory').isVisible(), true);

  // 1) Whole Database Randomized Lottery (draws from across all categories)
  await Promise.all([
    excelAdminPage.waitForFunction(() => STATE.lotteryMode === 'global' && (STATE.lotteryQueue || []).length >= 10),
    excelAdminPage.locator('#btnShuffleGlobal').click()
  ]);
  const globalCats = await excelAdminPage.evaluate(() => [...new Set((STATE.lotteryQueue || []).map(x => x.category))]);
  assert.equal(globalCats.includes('CAT_BAT') && globalCats.includes('CAT_BOWL') && globalCats.includes('CAT_WK') && globalCats.includes('PLATINUM'), true);
  assert.equal((await excelAdminPage.locator('#activeLotteryModeBadge').textContent()).includes('Whole Database Lottery'), true);
  assert.equal(await excelAdminPage.locator('#lotteryCardGlobal.is-active').isVisible(), true);

  // 2) Category-Wise Lottery (PLATINUM via dropdown + CAT_WK via quick pill)
  await excelAdminPage.locator('#shuffleCategorySelect').selectOption('PLATINUM');
  await Promise.all([
    excelAdminPage.waitForFunction(() => STATE.lotteryMode === 'category' && STATE.lotteryCategory === 'PLATINUM' && (STATE.lotteryQueue || []).length === 1),
    excelAdminPage.locator('#btnShuffleCategory').click()
  ]);
  const platQueue = await excelAdminPage.evaluate(() => STATE.lotteryQueue);
  assert.deepEqual(platQueue.map(x => x.name), ['Mahmudullah']);
  assert.equal((await excelAdminPage.locator('#activeLotteryModeBadge').textContent()).includes('Category Lottery · PLATINUM'), true);
  assert.equal(await excelAdminPage.locator('#lotteryCardCategory.is-active').isVisible(), true);

  await Promise.all([
    excelAdminPage.waitForFunction(() => STATE.lotteryMode === 'category' && STATE.lotteryCategory === 'CAT_WK' && (STATE.lotteryQueue || []).length === 2),
    excelAdminPage.locator('#lotteryCategoryPills .lottery-cat-chip', { hasText: 'CAT_WK' }).click()
  ]);
  const wkQueue = await excelAdminPage.evaluate(() => STATE.lotteryQueue);
  assert.equal(wkQueue.every(x => x.category === 'CAT_WK'), true);
  await excelAdminPage.locator('#btnRevealCode').click();
  await excelAdminPage.waitForFunction(() => activePlayer && activePlayer.category === 'CAT_WK' && !document.getElementById('livePlayerBody').classList.contains('is-preparing-player'));

  await Promise.all([
    excelAdminPage.waitForFunction(() => !activePlayer && (STATE.lotteryQueue || []).length === 0),
    excelAdminPage.locator('#btnResetLotteryCodes').click()
  ]);

  // Case 10: Jersey Number in Player DB + shown inside Player Figure SVG + Live Popup + Excel import
  await excelAdminPage.evaluate(() => showSection('sectionPlayerDatabase'));
  await excelAdminPage.evaluate(() => openPlayerEdit('PLATINUM'));
  await excelAdminPage.waitForSelector('#playerEditJersey');
  await excelAdminPage.locator('#playerEditName').fill('Captain Ten');
  await excelAdminPage.locator('#playerEditJersey').fill('#10');
  await excelAdminPage.locator('#playerEditPositionInput').fill('All-Rounder');
  await Promise.all([
    excelAdminPage.waitForFunction(() => (STATE.playersSnapshot?.PLATINUM || []).some(x => x.name === 'Captain Ten' && x.jerseyNumber === '10')),
    excelAdminPage.locator('#playerEditOverlay button.green').click()
  ]);

  const jerseyTile = excelAdminPage.locator('#playersList-PLATINUM .player-tile[data-name="Captain Ten"]');
  const jerseyTileImgSrc = await jerseyTile.locator('img').getAttribute('src');
  assert.match(jerseyTileImgSrc, /^data:image\/svg\+xml/);
  assert.equal(decodeURIComponent(jerseyTileImgSrc).includes('>10</text>'), true);
  assert.equal((await jerseyTile.textContent()).includes('#10'), true);

  // Also test Excel .xlsx with Jersey column ('07')
  const xlsxJerseyPath = path.join(os.tmpdir(), `jersey-xlsx-${process.pid}.xlsx`);
  fs.writeFileSync(xlsxJerseyPath, buildTestXlsxBuffer([
    {
      name: 'PLATINUM',
      rows: [
        ['Name', 'Jersey', 'Positions'],
        ['Keeper Seven', '07', 'Wicket Keeper']
      ]
    }
  ]));
  await excelAdminPage.locator('#excelPlayersFileInput').setInputFiles(xlsxJerseyPath);
  await Promise.all([
    excelAdminPage.waitForFunction(() => (STATE.playersSnapshot?.PLATINUM || []).some(x => x.name === 'Keeper Seven' && x.jerseyNumber === '07')),
    excelAdminPage.locator('#btnImportExcel').click()
  ]);
  fs.unlinkSync(xlsxJerseyPath);

  const keeperTileImgSrc = await excelAdminPage.locator('#playersList-PLATINUM .player-tile[data-name="Keeper Seven"] img').getAttribute('src');
  assert.equal(decodeURIComponent(keeperTileImgSrc).includes('>07</text>'), true);

  // Open Captain Ten in Live Auction -> verify figure SVG shows 10 and #popupJerseyBadge shows #10
  await excelAdminPage.evaluate(() => {
    showSection('sectionLiveAuction');
    startAuctionFromQueue('PLATINUM', 'Captain Ten', 50, null);
  });
  await excelAdminPage.waitForFunction(() => activePlayer && activePlayer.name === 'Captain Ten' && !document.getElementById('livePlayerBody').classList.contains('is-preparing-player'));
  const livePopupImgSrc = await excelAdminPage.locator('#popupImg').getAttribute('src');
  assert.match(livePopupImgSrc, /^data:image\/svg\+xml/);
  assert.equal(decodeURIComponent(livePopupImgSrc).includes('>10</text>'), true);
  assert.equal(await excelAdminPage.locator('#popupJerseyBadge').isVisible(), true);
  assert.equal(await excelAdminPage.locator('#popupJerseyBadge').textContent(), '#10');

  // Case 11: Selling Captain Ten to T1 launches flying transfer card + SVG arc into Arena Standings [data-team-id="T1"] and lands cleanly
  excelAdmin.emit('player:sold', { category: 'PLATINUM', name: 'Captain Ten', price: 50, teamId: 'T1' });
  await excelAdminPage.waitForSelector('.flying-transfer-card[data-player-name="Captain Ten"][data-target-team-id="T1"]');
  await excelAdminPage.waitForSelector('.flying-transfer-svg path');
  assert.equal((await excelAdminPage.locator('.flying-transfer-card').textContent()).includes('Tigers'), true);
  await excelAdminPage.waitForFunction(() => document.querySelector('#auctionScoreboard .score-tile[data-team-id="T1"]')?.classList.contains('transfer-landed'));
  await excelAdminPage.waitForFunction(() => !document.querySelector('.flying-transfer-card'));
  await excelAdminPage.waitForFunction(() => document.getElementById('soldAnimationOverlay')?.classList.contains('hidden'));

  // Case 12: Edit particular category's Base Bid & Bid Step in Player DB and enforce admin auth
  await excelAdminPage.evaluate(() => showSection('sectionPlayerDatabase'));
  const platCard = excelAdminPage.locator('#playersList-PLATINUM').locator('..');
  await platCard.locator('.cat-base-input').fill('120');
  await platCard.locator('.cat-step-input').fill('25');
  await Promise.all([
    excelAdminPage.waitForFunction(() => {
      const c = STATE.categories.find(x => x.id === 'PLATINUM');
      return c && c.base === 120 && c.increment === 25;
    }),
    platCard.locator('.cat-pricing-save').click()
  ]);
  const updatedPlatHeader = await platCard.textContent();
  assert.equal(updatedPlatHeader.includes('Base ৳120 · Step ৳25'), true);

  // Unsold Keeper Seven reflects new Base ৳120; sold Captain Ten remains at 50; live bid steps by 25
  const keeperPriceText = await excelAdminPage.locator('#playersList-PLATINUM .player-tile[data-name="Keeper Seven"] .price').textContent();
  assert.equal(keeperPriceText, '৳120');
  p = event(exT1Sock, 'auth:team_error');
  exT1Sock.emit('admin:updateCategory', { id: 'PLATINUM', base: 1, increment: 1 });
  await p;

  await excelAdminPage.evaluate(() => {
    showSection('sectionLiveAuction');
    const c = STATE.categories.find(x => x.id === 'PLATINUM');
    startAuctionFromQueue('PLATINUM', 'Keeper Seven', c.base, null);
  });
  await excelAdminPage.waitForFunction(() => activePlayer && activePlayer.name === 'Keeper Seven' && !document.getElementById('livePlayerBody').classList.contains('is-preparing-player'));
  assert.equal(await excelAdminPage.locator('#popupPrice').textContent(), '120');
  await excelAdminPage.locator('#adminBidControls .bid-step-up').click();
  await excelAdminPage.waitForFunction(() => document.getElementById('popupPrice').textContent === '145');

  // Case 13: Remove profile picture for Captain AND for Player
  await excelAdminPage.evaluate(() => {
    const teams = STATE.teams.map(t => t.id === 'T1' ? { ...t, captainName: 'Rafi', captainPhoto: 'https://example.com/cap.png' } : t);
    socket.emit('admin:updateConfig', { teams });
  });
  await excelAdminPage.evaluate(() => showSection('sectionTeamConfig'));
  await excelAdminPage.waitForFunction(() => STATE.teams.find(t => t.id === 'T1')?.captainPhoto === 'https://example.com/cap.png');
  const t1ConfigCard = excelAdminPage.locator('#teamsConfigContainer .team-config-card').first();
  assert.equal(await t1ConfigCard.locator('.btn-remove-captain-photo').isVisible(), true);
  await Promise.all([
    excelAdminPage.waitForFunction(() => !STATE.teams.find(t => t.id === 'T1')?.captainPhoto),
    t1ConfigCard.locator('.btn-remove-captain-photo').click()
  ]);

  // Now test removing Player photo (including active player live update back to SVG figure)
  await excelAdminPage.evaluate(() => {
    const list = STATE.playersSnapshot.PLATINUM.map(pl => pl.name === 'Keeper Seven' ? { ...pl, image: 'https://example.com/keeper7.png' } : pl);
    socket.emit('players:save', { category: 'PLATINUM', players: list });
  });
  await excelAdminPage.waitForFunction(() => STATE.playersSnapshot.PLATINUM.find(x => x.name === 'Keeper Seven')?.image === 'https://example.com/keeper7.png');
  await excelAdminPage.evaluate(() => openPlayerEdit('PLATINUM', 'Keeper Seven'));
  await excelAdminPage.waitForSelector('#btnRemovePlayerPhoto:not(.hidden)');
  await excelAdminPage.locator('#btnRemovePlayerPhoto').click();
  assert.equal(await excelAdminPage.locator('#btnRemovePlayerPhoto').isVisible(), false);
  await Promise.all([
    excelAdminPage.waitForFunction(() => STATE.playersSnapshot.PLATINUM.find(x => x.name === 'Keeper Seven')?.image === null),
    excelAdminPage.locator('#playerEditOverlay button.green').click()
  ]);
  const livePopupImgAfterRemove = await excelAdminPage.locator('#popupImg').getAttribute('src');
  assert.match(livePopupImgAfterRemove, /^data:image\/svg\+xml/);
  assert.equal(decodeURIComponent(livePopupImgAfterRemove).includes('>07</text>'), true);

  // Case 14: Flying player-to-team transfer animation works in Team panel (Dashboard, Live Bidding, Mobile) and Viewer panel (Dashboard & Live Bidding)
  const animTeamCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const animTeamPage = await animTeamCtx.newPage();
  animTeamPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await animTeamPage.goto(url);
  await animTeamPage.getByRole('heading', { name: 'Excel Import League' }).click();
  await animTeamPage.locator('[data-login-role="team"]').click();
  await animTeamPage.locator('#participantConnectBtn').click();
  await animTeamPage.locator('#loginTeamId').selectOption('T1');
  await animTeamPage.locator('#loginPass').fill('t1-pass');
  await animTeamPage.getByRole('button', { name: 'Enter auction room' }).click();
  await animTeamPage.waitForSelector('#appContainer:not(.hidden)');
  await animTeamPage.waitForSelector('#dashboardScoreboard .score-tile[data-team-id="T2"]');

  const animViewerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const animViewerPage = await animViewerCtx.newPage();
  animViewerPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await animViewerPage.goto(url);
  await animViewerPage.getByRole('heading', { name: 'Excel Import League' }).click();
  await animViewerPage.locator('[data-login-role="listener"]').click();
  await animViewerPage.locator('#participantConnectBtn').click();
  await animViewerPage.locator('#loginPass').fill('1234');
  await animViewerPage.getByRole('button', { name: 'Enter auction room' }).click();
  await animViewerPage.waitForSelector('#appContainer:not(.hidden)');
  await animViewerPage.waitForSelector('#viewerScoreboard .score-tile[data-team-id="T2"]');

  // 14A: Team & Viewer sitting on Dashboard -> player sold to T2 animates cleanly onto #dashboardScoreboard / #viewerScoreboard
  excelAdmin.emit('player:sold', { category: 'PLATINUM', name: 'Keeper Seven', price: 145, teamId: 'T2' });
  await Promise.all([
    animTeamPage.waitForSelector('.flying-transfer-card[data-player-name="Keeper Seven"][data-target-team-id="T2"]'),
    animTeamPage.waitForSelector('.flying-transfer-svg path'),
    animViewerPage.waitForSelector('.flying-transfer-card[data-player-name="Keeper Seven"][data-target-team-id="T2"]'),
    animViewerPage.waitForSelector('.flying-transfer-svg path')
  ]);
  await Promise.all([
    animTeamPage.waitForFunction(() => document.querySelector('#dashboardScoreboard .score-tile[data-team-id="T2"]')?.classList.contains('transfer-landed')),
    animViewerPage.waitForFunction(() => document.querySelector('#viewerScoreboard .score-tile[data-team-id="T2"]')?.classList.contains('transfer-landed'))
  ]);
  await Promise.all([
    animTeamPage.waitForFunction(() => !document.querySelector('.flying-transfer-card')),
    animViewerPage.waitForFunction(() => !document.querySelector('.flying-transfer-card'))
  ]);

  // 14B: Team & Viewer on Live Bidding (plus Mobile Team 390x844 fallback badge) -> player sold to T1
  await animTeamPage.evaluate(() => showSection('sectionLiveAuction'));
  await animViewerPage.evaluate(() => showSection('sectionLiveAuction'));
  await animTeamPage.waitForSelector('#auctionScoreboard .score-tile[data-team-id="T1"]');
  await animViewerPage.waitForSelector('#auctionScoreboard .score-tile[data-team-id="T1"]');

  const mobileTeamCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mobileTeamPage = await mobileTeamCtx.newPage();
  mobileTeamPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await mobileTeamPage.goto(url);
  await mobileTeamPage.getByRole('heading', { name: 'Excel Import League' }).click();
  await mobileTeamPage.locator('[data-login-role="team"]').click();
  await mobileTeamPage.locator('#participantConnectBtn').click();
  await mobileTeamPage.locator('#loginTeamId').selectOption('T1');
  await mobileTeamPage.locator('#loginPass').fill('t1-pass');
  await mobileTeamPage.getByRole('button', { name: 'Enter auction room' }).click();
  await mobileTeamPage.waitForSelector('#appContainer:not(.hidden)');
  await mobileTeamPage.evaluate(() => showSection('sectionLiveAuction'));

  excelAdmin.emit('admin:select_player', { category: 'CAT_BOWL', name: 'Taskin Ahmed', base: 50, currentPrice: 50 });
  await Promise.all([
    animTeamPage.waitForSelector('#auctionPlayerPopup:not(.hidden)'),
    animViewerPage.waitForSelector('#auctionPlayerPopup:not(.hidden)'),
    mobileTeamPage.waitForSelector('#auctionPlayerPopup:not(.hidden)')
  ]);

  excelAdmin.emit('player:sold', { category: 'CAT_BOWL', name: 'Taskin Ahmed', price: 50, teamId: 'T1' });
  await Promise.all([
    animTeamPage.waitForSelector('.flying-transfer-card[data-player-name="Taskin Ahmed"][data-target-team-id="T1"]'),
    animTeamPage.waitForSelector('.flying-transfer-svg path'),
    animViewerPage.waitForSelector('.flying-transfer-card[data-player-name="Taskin Ahmed"][data-target-team-id="T1"]'),
    animViewerPage.waitForSelector('.flying-transfer-svg path'),
    mobileTeamPage.waitForSelector('.flying-transfer-card[data-player-name="Taskin Ahmed"][data-target-team-id="T1"]'),
    mobileTeamPage.waitForSelector('.flying-transfer-target-pill[data-team-id="T1"]')
  ]);
  await Promise.all([
    animTeamPage.waitForFunction(() => document.querySelector('#auctionScoreboard .score-tile[data-team-id="T1"]')?.classList.contains('transfer-landed')),
    animViewerPage.waitForFunction(() => document.querySelector('#auctionScoreboard .score-tile[data-team-id="T1"]')?.classList.contains('transfer-landed')),
    mobileTeamPage.waitForFunction(() => document.querySelector('.flying-transfer-target-pill[data-team-id="T1"]')?.classList.contains('transfer-landed'))
  ]);
  await Promise.all([
    animTeamPage.waitForFunction(() => !document.querySelector('.flying-transfer-card')),
    animViewerPage.waitForFunction(() => !document.querySelector('.flying-transfer-card')),
    mobileTeamPage.waitForFunction(() => !document.querySelector('.flying-transfer-card'))
  ]);

  // Case 15: Football peak-bid reserve & UI gray-out lock (must hold base prices for all remaining unfilled squad slots, e.g. 9 players)
  const capAdminCtx = await browser.newContext();
  const capAdminPage = await capAdminCtx.newPage();
  capAdminPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await capAdminPage.goto(url);
  await capAdminPage.getByRole('button', { name: '+ Create auction room', exact: true }).click();
  await capAdminPage.locator('#createRoomForm .sport-option-btn[data-sport="football"]').click();
  await capAdminPage.locator('#roomName').fill('Football Reserve 9 Cup');
  await capAdminPage.locator('#roomAdminPassword').fill('res-pass-2026');
  await capAdminPage.getByRole('button', { name: 'Create room & set up tournament' }).click();
  await capAdminPage.waitForSelector('#appContainer:not(.hidden)');
  const capSession = await capAdminPage.evaluate(() => JSON.parse(localStorage.getItem('auctioncmd.session.v1')));
  const capRoomId = capSession.username;
  const capAdmin = await connect();
  p = event(capAdmin, 'manager:logged_in');
  capAdmin.emit('manager:login', { username: capRoomId, password: 'res-pass-2026' });
  await p;

  p = event(capAdmin, 'state:updated');
  capAdmin.emit('admin:updateConfig', {
    teams: [
      { id: 'R1', name: 'Red Reserve', password: 'r1', purse: 500, positionLimits: { 'Goal Keeper': 1, Defense: 2, Midfield: 4, Forward: 2 } },
      { id: 'B1', name: 'Blue Rich', password: 'b1', purse: 2000, positionLimits: { 'Goal Keeper': 1, Defense: 2, Midfield: 4, Forward: 2 } }
    ],
    categories: [
      { id: 'GK_W', name: 'Goalkeeper_White', base: 50, increment: 10 },
      { id: 'DEF_W', name: 'Defender_White', base: 50, increment: 10 },
      { id: 'MID_W', name: 'Midfielder_White', base: 50, increment: 10 },
      { id: 'FWD_W', name: 'Forward_White', base: 50, increment: 10 }
    ]
  });
  await p;

  // Populate 9+ unsold players across positions (each category base = 50 -> 8 remaining slots reserve 8 * 50 = 400 -> R1 peak bid is 100!)
  for (const [cid, list] of [
    ['GK_W', [{ name: 'GK A', positions: ['Goal Keeper'] }, { name: 'GK B', positions: ['Goal Keeper'] }]],
    ['DEF_W', [{ name: 'DEF A', positions: ['Defense'] }, { name: 'DEF B', positions: ['Defense'] }, { name: 'DEF C', positions: ['Defense'] }]],
    ['MID_W', [{ name: 'MID A', positions: ['Midfield'] }, { name: 'MID B', positions: ['Midfield'] }, { name: 'MID C', positions: ['Midfield'] }, { name: 'MID D', positions: ['Midfield'] }, { name: 'MID E', positions: ['Midfield'] }]],
    ['FWD_W', [{ name: 'FWD A', positions: ['Forward'] }, { name: 'FWD B', positions: ['Forward'] }, { name: 'FWD C', positions: ['Forward'] }]]
  ]) {
    p = event(capAdmin, 'state:updated');
    capAdmin.emit('players:save', { category: cid, players: list });
    await p;
  }

  const r1Sock = await connect();
  p = event(r1Sock, 'auction:enter');
  r1Sock.emit('team:login', { hostId: capRoomId, role: 'team', teamId: 'R1', password: 'r1' });
  await p;

  const r1Ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const r1Page = await r1Ctx.newPage();
  r1Page.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await r1Page.goto(url);
  await r1Page.getByRole('heading', { name: 'Football Reserve 9 Cup' }).click();
  await r1Page.locator('[data-login-role="team"]').click();
  await r1Page.locator('#participantConnectBtn').click();
  await r1Page.locator('#loginTeamId').selectOption('R1');
  await r1Page.locator('#loginPass').fill('r1');
  await r1Page.getByRole('button', { name: 'Enter auction room' }).click();
  await r1Page.waitForSelector('#appContainer:not(.hidden)');
  await r1Page.evaluate(() => showSection('sectionLiveAuction'));

  p = event(capAdmin, 'popup:open');
  capAdmin.emit('admin:select_player', { category: 'FWD_W', name: 'FWD A', base: 50, currentPrice: 50 });
  await p;
  capAdmin.emit('admin:start_bidding');

  // R1 starts eligible at 50; once B1 bids 100, nextBid = 110 breaks R1's 400 reserve (500 - 110 = 390 < 400) -> R1 greys out + CAN'T BID + server rejects 110!
  await r1Page.waitForFunction(() => document.getElementById('btnTeamBid')?.textContent === 'BID ৳50' && !document.getElementById('btnTeamBid')?.disabled);
  p = event(capAdmin, 'player:bid');
  capAdmin.emit('player:bid', { category: 'FWD_W', name: 'FWD A', price: 100, teamId: 'B1' });
  await p;

  await r1Page.waitForFunction(() => {
    const btn = document.getElementById('btnTeamBid');
    const pop = document.getElementById('auctionPlayerPopup');
    const tile = document.querySelector('#auctionScoreboard .score-tile[data-team-id="R1"]');
    return btn?.disabled === true && btn?.textContent === "CAN'T BID" && pop?.style.filter.includes('grayscale') && tile?.style.filter.includes('grayscale');
  });

  p = event(r1Sock, 'admin:toast');
  r1Sock.emit('player:bid', { category: 'FWD_W', name: 'FWD A', price: 110, teamId: 'R1' });
  const reserveErr = await p;
  assert.match(reserveErr.msg, /Must reserve ৳400/i);

  // Case 16: Football 4-team / 4-player category parity -> after 3 teams buy 3 players, 4th player locks the 3 teams & auto-sells when 4th team bids
  p = event(capAdmin, 'state:updated');
  capAdmin.emit('admin:updateConfig', {
    teams: [
      { id: 'RED', name: 'Red', password: 'p1', purse: 1000, positionLimits: { 'Goal Keeper': 1, Defense: 2, Midfield: 4, Forward: 2 } },
      { id: 'GRC', name: 'GRC', password: 'p2', purse: 1000, positionLimits: { 'Goal Keeper': 1, Defense: 2, Midfield: 4, Forward: 2 } },
      { id: 'PUR', name: 'Purple', password: 'p3', purse: 1000, positionLimits: { 'Goal Keeper': 1, Defense: 2, Midfield: 4, Forward: 2 } },
      { id: 'BLU', name: 'Blue', password: 'p4', purse: 1000, positionLimits: { 'Goal Keeper': 1, Defense: 2, Midfield: 4, Forward: 2 } }
    ],
    categories: [
      { id: 'MID_4', name: 'Midfielder_White', base: 50, increment: 10 }
    ]
  });
  await p;
  p = event(capAdmin, 'state:updated');
  capAdmin.emit('players:save', {
    category: 'MID_4',
    players: [
      { name: 'Mid 1', positions: ['Midfield'] },
      { name: 'Mid 2', positions: ['Midfield'] },
      { name: 'Mid 3', positions: ['Midfield'] },
      { name: 'Mid 4', positions: ['Midfield'] }
    ]
  });
  await p;

  const redSock = await connect();
  await new Promise(resolve => { redSock.once('auction:enter', resolve); redSock.emit('team:login', { hostId: capRoomId, role: 'team', teamId: 'RED', password: 'p1' }); });
  const bluSock = await connect();
  await new Promise(resolve => { bluSock.once('auction:enter', resolve); bluSock.emit('team:login', { hostId: capRoomId, role: 'team', teamId: 'BLU', password: 'p4' }); });

  const redPage = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
  redPage.on('pageerror', err => pageErrors.push(err.stack || String(err)));
  await redPage.goto(url);
  await redPage.getByRole('heading', { name: 'Football Reserve 9 Cup' }).click();
  await redPage.locator('[data-login-role="team"]').click();
  await redPage.locator('#participantConnectBtn').click();
  await redPage.locator('#loginTeamId').selectOption('RED');
  await redPage.locator('#loginPass').fill('p1');
  await redPage.getByRole('button', { name: 'Enter auction room' }).click();
  await redPage.waitForSelector('#appContainer:not(.hidden)');
  await redPage.evaluate(() => showSection('sectionLiveAuction'));

  // Sell 3 players to Red, GRC, Purple (leaving Mid 4 and Blue unfulfilled in MID_4)
  for (const [plName, tid] of [['Mid 1', 'RED'], ['Mid 2', 'GRC'], ['Mid 3', 'PUR']]) {
    capAdmin.emit('admin:select_player', { category: 'MID_4', name: plName, base: 50, currentPrice: 50 });
    await event(capAdmin, 'popup:open');
    p = event(capAdmin, 'player:sold');
    capAdmin.emit('player:sold', { category: 'MID_4', name: plName, price: 50, teamId: tid });
    await p;
  }

  // Put 4th player Mid 4 on stage -> Red must be grayed out / CAN'T BID even though Midfield quota is 1/4!
  p = event(capAdmin, 'popup:open');
  capAdmin.emit('admin:select_player', { category: 'MID_4', name: 'Mid 4', base: 50, currentPrice: 50 });
  await p;
  capAdmin.emit('admin:start_bidding');
  await redPage.waitForFunction(() => {
    const btn = document.getElementById('btnTeamBid');
    const redTile = document.querySelector('#auctionScoreboard .score-tile[data-team-id="RED"]');
    const bluTile = document.querySelector('#auctionScoreboard .score-tile[data-team-id="BLU"]');
    return btn?.disabled === true && btn?.textContent === "CAN'T BID" && redTile?.style.filter.includes('grayscale') && bluTile?.style.filter === 'none';
  });

  // Red bid attempt blocked on server; Blue bid immediately triggers ⚡ AUTO-SOLD!
  p = event(redSock, 'admin:toast');
  redSock.emit('player:bid', { category: 'MID_4', name: 'Mid 4', price: 50, teamId: 'RED' });
  const reservedErr = await p;
  assert.match(reservedErr.msg, /Reserved for Blue/i);

  const autoSoldP = event(capAdmin, 'player:sold');
  const autoToastP = event(bluSock, 'admin:toast');
  bluSock.emit('player:bid', { category: 'MID_4', name: 'Mid 4', price: 50, teamId: 'BLU' });
  const autoSoldEv = await autoSoldP;
  const autoToastEv = await autoToastP;
  assert.equal(autoSoldEv.payload.name, 'Mid 4');
  assert.equal(autoSoldEv.payload.teamId, 'BLU');
  assert.equal(autoSoldEv.payload.price, 50);
  assert.match(autoToastEv.msg, /AUTO-SOLD: Mid 4 to Blue/i);

  // Case 17: Football player reset + team reset + bulk "Reset Acquired Players" keep custom purse & clear quotas/bids cleanly
  await capAdminPage.evaluate(() => showSection('sectionPlayerDatabase'));
  await capAdminPage.waitForSelector('#playersList-MID_4 .player-tile[data-name="Mid 4"] .btn-reset-player');

  // 17A: Reset single acquired player Mid 4 -> Blue refunded 950 -> 1000, MID 0/4, activeBids/soldPrices cleared, can be re-sold cleanly
  capAdminPage.once('dialog', d => d.accept());
  await Promise.all([
    capAdminPage.waitForFunction(() => {
      const blu = STATE.teams.find(t => t.id === 'BLU');
      return blu && blu.purse === 1000 && !(STATE.soldPrices && STATE.soldPrices['MID_4:Mid 4'] !== undefined) && !(STATE.activeBids && STATE.activeBids['MID_4:Mid 4'] !== undefined) && (STATE.teams || []).every(t => !(t.purchases?.MID_4 || []).includes('Mid 4'));
    }),
    capAdminPage.locator('#playersList-MID_4 .player-tile[data-name="Mid 4"] .btn-reset-player').click()
  ]);

  // Re-auction Mid 4 cleanly after resetting -> Blue auto-wins at 50 again
  p = event(capAdmin, 'popup:open');
  capAdmin.emit('admin:select_player', { category: 'MID_4', name: 'Mid 4', base: 50, currentPrice: 50 });
  await p;
  capAdmin.emit('admin:start_bidding');
  const reSoldP = event(capAdmin, 'player:sold');
  bluSock.emit('player:bid', { category: 'MID_4', name: 'Mid 4', price: 50, teamId: 'BLU' });
  const reSoldEv = await reSoldP;
  assert.equal(reSoldEv.payload.name, 'Mid 4');
  assert.equal(reSoldEv.payload.teamId, 'BLU');
  assert.equal(reSoldEv.payload.price, 50);

  // 17B: Reset single team RED -> keeps initialPurse 1000 (NOT 500) and clears Mid 1 soldPrices/activeBids
  p = event(capAdmin, 'state:updated');
  capAdmin.emit('admin:resetTeam', { teamId: 'RED' });
  const afterResetRed = await p;
  const resetRedTeam = afterResetRed.teams.find(t => t.id === 'RED');
  assert.equal(resetRedTeam.purse, 1000);
  assert.deepEqual(resetRedTeam.purchases, {});
  assert.equal(afterResetRed.soldPrices['MID_4:Mid 1'], undefined);

  // 17C: Bulk "Reset Acquired Players" in Player DB + non-admin auth check
  p = event(redSock, 'auth:team_error');
  redSock.emit('admin:resetAcquiredPlayers');
  await p;

  await capAdminPage.waitForSelector('#btnResetAcquiredDB');
  capAdminPage.once('dialog', d => d.accept());
  await Promise.all([
    capAdminPage.waitForFunction(() =>
      STATE.teams.length === 4 &&
      STATE.teams.every(t => t.purse === 1000 && Object.keys(t.purchases || {}).length === 0) &&
      Object.keys(STATE.soldPrices || {}).length === 0 &&
      Object.keys(STATE.activeBids || {}).length === 0 &&
      (STATE.playersSnapshot?.MID_4 || []).length === 4
    ),
    capAdminPage.locator('#btnResetAcquiredDB').click()
  ]);
  const redQuotaAfterReset = await redPage.locator('#auctionScoreboard .score-tile[data-team-id="RED"] .football-quota-pills').textContent();
  assert.equal(redQuotaAfterReset.includes('MID 0/4'), true);

  // Case 18: Agent Format Guide toggle + Football CSV alias import (Goalkeeper/Defender/Midfielder/Forward + AUCTION SUMMARY footer stop)
  await capAdminPage.locator('#btnAgentFormatGuide').click();
  await capAdminPage.waitForSelector('#excelFormatGuide:not(.hidden)');
  const guideText = await capAdminPage.locator('#excelFormatGuideCode').textContent();
  assert.equal(guideText.includes('AUCTION PLAYER SHEET FORMAT') && guideText.includes('Goal Keeper') && guideText.includes('Midfield'), true);

  const fbCsvPath = path.join(os.tmpdir(), `football-agent-test-${process.pid}.csv`);
  fs.writeFileSync(fbCsvPath, [
    'Category,Player Name,No.,Position',
    'GOALKEEPER_WHITE,Anjir GK,1,Goalkeeper',
    'DEFENDER_WHITE,Amir DEF,4,Defender',
    'MIDFIELDER_WHITE,Sajjad MID,8,Midfielder',
    'FORWARD_WHITE,Foysal FWD,9,Forward',
    'AUCTION SUMMARY,,,',
    'Position,Players,,',
    'Goalkeeper,4,,',
    'No.,Team Manager,Team,',
    '1,Nayeem,Red,'
  ].join('\n'));
  await capAdminPage.locator('#excelPlayersFileInput').setInputFiles(fbCsvPath);
  await Promise.all([
    capAdminPage.waitForFunction(() => (STATE.playersSnapshot?.FORWARD_WHITE || []).some(p => p.name === 'Foysal FWD')),
    capAdminPage.locator('#btnImportExcel').click()
  ]);
  fs.unlinkSync(fbCsvPath);

  const fbImportedState = await capAdminPage.evaluate(() => STATE);
  assert.deepEqual(fbImportedState.playersSnapshot.GOALKEEPER_WHITE.map(p => ({ n: p.name, j: p.jerseyNumber, pos: p.positions })), [{ n: 'Anjir GK', j: '1', pos: ['Goal Keeper'] }]);
  assert.deepEqual(fbImportedState.playersSnapshot.DEFENDER_WHITE.map(p => ({ n: p.name, j: p.jerseyNumber, pos: p.positions })), [{ n: 'Amir DEF', j: '4', pos: ['Defense'] }]);
  const sajjad = fbImportedState.playersSnapshot.MID_4.find(p => p.name === 'Sajjad MID');
  assert.deepEqual({ n: sajjad.name, j: sajjad.jerseyNumber, pos: sajjad.positions }, { n: 'Sajjad MID', j: '8', pos: ['Midfield'] });
  assert.deepEqual(fbImportedState.playersSnapshot.FORWARD_WHITE.map(p => ({ n: p.name, j: p.jerseyNumber, pos: p.positions })), [{ n: 'Foysal FWD', j: '9', pos: ['Forward'] }]);
  assert.equal(fbImportedState.playersSnapshot.FORWARD_WHITE.length, 1);

  // Case 19: Clicking GAVEL DROP with no online high bidder gives Unsold vs Sell to Team at Base Price choice
  await capAdminPage.evaluate(() => {
    showSection('sectionLiveAuction');
    startAuctionFromQueue('GOALKEEPER_WHITE', 'Anjir GK', 50, null);
  });
  await capAdminPage.waitForFunction(() => activePlayer && activePlayer.name === 'Anjir GK' && !document.getElementById('livePlayerBody').classList.contains('is-preparing-player'));
  await capAdminPage.locator('#adminActionButtons button.yellow').click();
  await capAdminPage.waitForSelector('#soldActionOverlay:not(.hidden)');
  assert.equal(await capAdminPage.locator('#btnMarkUnsoldFromModal').isVisible(), true);
  assert.equal((await capAdminPage.locator('#btnConfirmSold').textContent()).includes('Sell @ ৳50'), true);
  await Promise.all([
    capAdminPage.waitForFunction(() => !!STATE.unsoldPlayers?.['GOALKEEPER_WHITE:Anjir GK'] && !activePlayer),
    capAdminPage.locator('#btnMarkUnsoldFromModal').click()
  ]);

  await capAdminPage.evaluate(() => startAuctionFromQueue('DEFENDER_WHITE', 'Amir DEF', 50, null));
  await capAdminPage.waitForFunction(() => activePlayer && activePlayer.name === 'Amir DEF' && !document.getElementById('livePlayerBody').classList.contains('is-preparing-player'));
  await capAdminPage.locator('#adminActionButtons button.yellow').click();
  await capAdminPage.waitForSelector('#soldActionOverlay:not(.hidden)');
  await capAdminPage.locator('#soldActionTeam').selectOption('GRC');
  await Promise.all([
    capAdminPage.waitForFunction(() => STATE.soldPrices?.['DEFENDER_WHITE:Amir DEF'] === 50 && (STATE.teams.find(t => t.id === 'GRC')?.purchases?.DEFENDER_WHITE || []).includes('Amir DEF')),
    capAdminPage.locator('#btnConfirmSold').click()
  ]);

  assert.deepEqual(pageErrors, []);
  console.log('PASS: Cricket, Football (4 fixed positions + team quotas), Badminton (lottery + 1st-to-last captain picks), Excel (.xlsx/.csv) import & per-category team add limits, Editable Category Base/Step, Remove Captain & Player Photos, Dual Live Bidding Lotteries (Whole DB + Category-Wise), Jersey Numbers in Player DB & Figure SVG, Flying Player-to-Team Transfer Animation, optional impact/RTM buttons, admin bid +/- (>=1000 & active timer), restart persistence, security headers, XSS escaping, and authorization.');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
}).finally(async () => {
  for (const c of clients) c.disconnect();
  if (browser) await browser.close();
  await stop();
  if (fs.existsSync(dataFile)) fs.unlinkSync(dataFile);
});
