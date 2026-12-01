const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const admin = require('firebase-admin');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const zlib = require('node:zlib');
const crypto = require('crypto');
function hashPassword(value) { const salt=crypto.randomBytes(16).toString('hex'); return 'scrypt$'+salt+'$'+crypto.scryptSync(value,salt,64).toString('hex'); }
function matchesPassword(value, stored) { if(typeof value!=='string'||typeof stored!=='string')return false; if(!stored.startsWith('scrypt$'))return value===stored; const [,salt,hash]=stored.split('$'); const actual=crypto.scryptSync(value,salt,64);const expected=Buffer.from(hash,'hex');return actual.length===expected.length&&crypto.timingSafeEqual(actual,expected); }

const VALID_SPORTS = ['cricket', 'football', 'badminton'];
const FOOTBALL_POSITIONS = ['Forward', 'Midfield', 'Defense', 'Goal Keeper'];

function normalizeSport(raw) {
    const s = String(raw || '').trim().toLowerCase();
    return VALID_SPORTS.includes(s) ? s : 'cricket';
}

function getLeagueSport(league) {
    return normalizeSport(league?.sport || league?.room?.sport || 'cricket');
}

function normalizePlayerPositions(raw) {
    const items = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []);
    const result = [];
    const seen = new Set();
    for (const entry of items) {
        if (typeof entry !== 'string') continue;
        for (const part of entry.split(',')) {
            const cleaned = part.replace(/\s+/g, ' ').trim().slice(0, 40);
            if (!cleaned) continue;
            const key = cleaned.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            result.push(cleaned);
            if (result.length >= 10) return result;
        }
    }
    return result;
}

const FOOTBALL_POSITION_ALIASES = {
    forward: 'Forward', fwd: 'Forward', fw: 'Forward', striker: 'Forward', st: 'Forward', cf: 'Forward', lw: 'Forward', rw: 'Forward', attacker: 'Forward',
    midfield: 'Midfield', midfielder: 'Midfield', mid: 'Midfield', mf: 'Midfield', cm: 'Midfield', cam: 'Midfield', cdm: 'Midfield', lm: 'Midfield', rm: 'Midfield',
    defense: 'Defense', defender: 'Defense', defence: 'Defense', def: 'Defense', df: 'Defense', cb: 'Defense', lb: 'Defense', rb: 'Defense', wingback: 'Defense',
    goalkeeper: 'Goal Keeper', gk: 'Goal Keeper', keeper: 'Goal Keeper', goalie: 'Goal Keeper'
};

function normalizeFootballPositions(raw) {
    const input = normalizePlayerPositions(raw);
    const matched = [];
    for (const item of input) {
        const lower = item.toLowerCase().replace(/[^a-z]/g, '');
        const found = FOOTBALL_POSITION_ALIASES[lower]
            || FOOTBALL_POSITIONS.find(fp => fp.toLowerCase().replace(/\s+/g, '') === lower);
        if (found && !matched.includes(found)) matched.push(found);
    }
    return matched;
}

function sanitizePositionLimits(raw) {
    const out = {};
    for (const pos of FOOTBALL_POSITIONS) {
        const val = raw && raw[pos];
        if (val === '' || val === null || val === undefined) {
            out[pos] = null;
        } else {
            const n = Math.floor(Number(val));
            out[pos] = (Number.isFinite(n) && n >= 0) ? Math.min(n, 99) : null;
        }
    }
    return out;
}

function sanitizeCategoryTeamAddLimit(raw) {
    if (raw === '' || raw === null || raw === undefined) return 0;
    const n = Math.floor(Number(raw));
    return (Number.isFinite(n) && n > 0) ? Math.min(n, 500) : 0;
}

function sanitizeJerseyNumber(raw) {
    if (raw === null || raw === undefined) return '';
    return String(raw).trim().replace(/^#+/, '').replace(/[^0-9A-Za-z]/g, '').slice(0, 4);
}

function decodeXmlEntities(str) {
    return String(str || '')
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
            const code = parseInt(hex, 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : '';
        })
        .replace(/&#([0-9]+);/g, (_, dec) => {
            const code = parseInt(dec, 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : '';
        })
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&');
}

function cleanSpreadsheetCell(val) {
    let text = String(val ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (/^[=@]/.test(text)) text = text.replace(/^[=@]+/, '').trim();
    return text.slice(0, 120);
}

function colRefToIndex(ref) {
    const letters = String(ref || '').replace(/[0-9]+/g, '').toUpperCase();
    if (!letters) return -1;
    let idx = 0;
    for (let i = 0; i < letters.length; i++) {
        idx = idx * 26 + (letters.charCodeAt(i) - 64);
    }
    return idx - 1;
}

function extractZipEntries(buf) {
    const MAX_ENTRIES = 60;
    const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
    const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
    const minEnd = Math.max(0, buf.length - 65558);
    let eocdOffset = -1;
    for (let i = buf.length - 22; i >= minEnd; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset === -1) throw new Error('Invalid XLSX archive');

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);
    if (totalEntries > MAX_ENTRIES) throw new Error('Excel file contains too many internal entries');

    const files = new Map();
    let offset = cdOffset;
    let totalBytes = 0;

    for (let i = 0; i < totalEntries; i++) {
        if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) break;
        const method = buf.readUInt16LE(offset + 10);
        const compressedSize = buf.readUInt32LE(offset + 20);
        const uncompressedSize = buf.readUInt32LE(offset + 24);
        const fileNameLen = buf.readUInt16LE(offset + 28);
        const extraLen = buf.readUInt16LE(offset + 30);
        const commentLen = buf.readUInt16LE(offset + 32);
        const localHeaderOffset = buf.readUInt32LE(offset + 42);
        const name = buf.toString('utf8', offset + 46, offset + 46 + fileNameLen).replace(/\\/g, '/');
        offset += 46 + fileNameLen + extraLen + commentLen;

        if (!name || name.endsWith('/') || uncompressedSize > MAX_ENTRY_BYTES) continue;
        if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
        const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
        const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        if (dataStart + compressedSize > buf.length) continue;

        const slice = buf.subarray(dataStart, dataStart + compressedSize);
        let out;
        if (method === 0) out = Buffer.from(slice);
        else if (method === 8) out = zlib.inflateRawSync(slice, { maxOutputLength: MAX_ENTRY_BYTES });
        else continue;

        totalBytes += out.length;
        if (totalBytes > MAX_TOTAL_BYTES) throw new Error('Excel file is too large when uncompressed');
        files.set(name, out);
    }
    return files;
}

function parseSharedStrings(xmlText) {
    const strings = [];
    if (!xmlText) return strings;
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
    let siMatch;
    while ((siMatch = siRegex.exec(xmlText)) !== null) {
        const inner = siMatch[1];
        const parts = [];
        const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
        let tMatch;
        while ((tMatch = tRegex.exec(inner)) !== null) {
            parts.push(decodeXmlEntities(tMatch[1]));
        }
        strings.push(parts.join(''));
    }
    return strings;
}

function parseXlsxWorksheetRows(xmlText, sharedStrings) {
    const rows = [];
    if (!xmlText) return rows;
    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
    let rowMatch;
    let rowCount = 0;
    while ((rowMatch = rowRegex.exec(xmlText)) !== null) {
        if (++rowCount > 2500) break;
        const rowBody = rowMatch[1];
        const rowArr = [];
        let fallbackCol = 0;
        const cellRegex = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gi;
        let cellMatch;
        while ((cellMatch = cellRegex.exec(rowBody)) !== null) {
            const attrs = cellMatch[1] || '';
            const body = cellMatch[2] || '';
            const rMatch = /\br=["']([^"']+)["']/i.exec(attrs);
            const tMatch = /\bt=["']([^"']+)["']/i.exec(attrs);
            const colIdx = rMatch ? colRefToIndex(rMatch[1]) : fallbackCol;
            const targetIdx = colIdx >= 0 ? colIdx : fallbackCol;
            fallbackCol = targetIdx + 1;
            const type = tMatch ? tMatch[1] : '';

            let val = '';
            if (type === 'inlineStr') {
                const parts = [];
                const tTag = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
                let tm;
                while ((tm = tTag.exec(body)) !== null) parts.push(decodeXmlEntities(tm[1]));
                val = parts.join('');
            } else {
                const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
                const rawVal = vMatch ? decodeXmlEntities(vMatch[1]) : '';
                if (type === 's') {
                    const sIdx = parseInt(rawVal, 10);
                    val = Number.isInteger(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : '';
                } else {
                    val = rawVal;
                }
            }
            rowArr[targetIdx] = cleanSpreadsheetCell(val);
        }
        if (rowArr.some(c => c && c.trim() !== '')) rows.push(rowArr);
    }
    return rows;
}

function parseXlsxSheets(buf) {
    const files = extractZipEntries(buf);
    const ssFile = files.get('xl/sharedStrings.xml');
    const sharedStrings = ssFile ? parseSharedStrings(ssFile.toString('utf8')) : [];
    const workbookXml = files.get('xl/workbook.xml')?.toString('utf8') || '';
    const relsXml = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8') || '';

    const relTargets = new Map();
    const relRegex = /<Relationship\b([^>]*)\/?\s*>/gi;
    let relMatch;
    while ((relMatch = relRegex.exec(relsXml)) !== null) {
        const attrs = relMatch[1];
        const id = /\bId=["']([^"']+)["']/i.exec(attrs)?.[1];
        const target = /\bTarget=["']([^"']+)["']/i.exec(attrs)?.[1];
        if (id && target) {
            const cleanTarget = target.replace(/^\/+/, '').startsWith('xl/') ? target.replace(/^\/+/, '') : `xl/${target.replace(/^\/+/, '')}`;
            relTargets.set(id, cleanTarget);
        }
    }

    const sheets = [];
    const sheetRegex = /<sheet\b([^>]*)\/?\s*>/gi;
    let sheetMatch;
    while ((sheetMatch = sheetRegex.exec(workbookXml)) !== null) {
        const attrs = sheetMatch[1];
        const name = decodeXmlEntities(/\bname=["']([^"']+)["']/i.exec(attrs)?.[1] || `Sheet${sheets.length + 1}`);
        const rid = /\b(?:r:)?id=["']([^"']+)["']/i.exec(attrs)?.[1];
        const targetPath = rid ? relTargets.get(rid) : null;
        const xmlBuf = targetPath ? files.get(targetPath) : null;
        if (xmlBuf) {
            sheets.push({ name, rows: parseXlsxWorksheetRows(xmlBuf.toString('utf8'), sharedStrings) });
        }
    }

    if (!sheets.length) {
        const fallbackKeys = Array.from(files.keys()).filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort();
        fallbackKeys.forEach((key, idx) => {
            sheets.push({ name: `Sheet${idx + 1}`, rows: parseXlsxWorksheetRows(files.get(key).toString('utf8'), sharedStrings) });
        });
    }
    return sheets;
}

function parseDelimitedTextRows(text) {
    const cleanText = String(text || '').replace(/^\uFEFF/, '');
    const firstLine = cleanText.split(/\r?\n/)[0] || '';
    const commaCount = (firstLine.match(/,/g) || []).length;
    const semiCount = (firstLine.match(/;/g) || []).length;
    const tabCount = (firstLine.match(/\t/g) || []).length;
    const delim = tabCount > commaCount && tabCount >= semiCount ? '\t' : (semiCount > commaCount ? ';' : ',');

    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < cleanText.length; i++) {
        const ch = cleanText[i];
        if (inQuotes) {
            if (ch === '"' && cleanText[i + 1] === '"') { field += '"'; i++; }
            else if (ch === '"') inQuotes = false;
            else field += ch;
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === delim) {
            row.push(cleanSpreadsheetCell(field));
            field = '';
        } else if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && cleanText[i + 1] === '\n') i++;
            row.push(cleanSpreadsheetCell(field));
            field = '';
            if (row.some(c => c !== '')) rows.push(row);
            row = [];
            if (rows.length >= 2500) break;
        } else {
            field += ch;
        }
    }
    if (field !== '' || row.length) {
        row.push(cleanSpreadsheetCell(field));
        if (row.some(c => c !== '')) rows.push(row);
    }
    return rows;
}

function parseXmlSpreadsheetOrHtml(text) {
    const sheets = [];
    if (/<Worksheet\b/i.test(text)) {
        const wsRegex = /<Worksheet\b[^>]*ss:Name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/Worksheet>/gi;
        let wsMatch;
        while ((wsMatch = wsRegex.exec(text)) !== null) {
            const name = decodeXmlEntities(wsMatch[1]);
            const rows = [];
            const rowRegex = /<Row\b[^>]*>([\s\S]*?)<\/Row>/gi;
            let rowMatch;
            while ((rowMatch = rowRegex.exec(wsMatch[2])) !== null && rows.length < 2500) {
                const cells = [];
                const cellRegex = /<Cell\b([^>]*)>([\s\S]*?)<\/Cell>/gi;
                let cellMatch;
                while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
                    const idxAttr = /\bss:Index=["'](\d+)["']/i.exec(cellMatch[1]);
                    const targetIdx = idxAttr ? Math.max(0, parseInt(idxAttr[1], 10) - 1) : cells.length;
                    const dataMatch = /<Data\b[^>]*>([\s\S]*?)<\/Data>/i.exec(cellMatch[2]);
                    cells[targetIdx] = cleanSpreadsheetCell(dataMatch ? decodeXmlEntities(dataMatch[1]) : '');
                }
                if (cells.some(c => c && c.trim() !== '')) rows.push(cells);
            }
            sheets.push({ name, rows });
        }
        return sheets;
    }
    if (/<tr\b/i.test(text)) {
        const rows = [];
        const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
        let trMatch;
        while ((trMatch = trRegex.exec(text)) !== null && rows.length < 2500) {
            const cells = [];
            const tdRegex = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
            let tdMatch;
            while ((tdMatch = tdRegex.exec(trMatch[1])) !== null) {
                cells.push(cleanSpreadsheetCell(decodeXmlEntities(tdMatch[1].replace(/<[^>]+>/g, ' '))));
            }
            if (cells.some(c => c && c.trim() !== '')) rows.push(cells);
        }
        return [{ name: 'Sheet1', rows }];
    }
    return null;
}

function parseSpreadsheetBuffer(buf, fileName = '') {
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw new Error('Uploaded file is empty');
    if (buf.length > 2 * 1024 * 1024) throw new Error('Excel file exceeds 2 MB limit');

    if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
        return parseXlsxSheets(buf);
    }
    if (buf.length >= 4 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) {
        throw new Error('Legacy binary .xls files are not supported. Please Save As .xlsx or .csv in Excel and upload again.');
    }
    const text = buf.toString('utf8');
    const xmlOrHtmlSheets = parseXmlSpreadsheetOrHtml(text);
    if (xmlOrHtmlSheets) return xmlOrHtmlSheets;
    return [{ name: path.basename(String(fileName || 'Sheet1'), path.extname(String(fileName || ''))) || 'Sheet1', rows: parseDelimitedTextRows(text) }];
}

function normalizeHeaderToken(cell) {
    return String(cell || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normalizeCategoryLookupKey(val) {
    return String(val || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

function interpretImportedSheets({ sheets, league, targetCategory = '', allowCreateCategories = false }) {
    const categories = Array.isArray(league?.categories) ? league.categories : [];
    const leagueSport = getLeagueSport(league);
    const defaultBase = leagueSport === 'badminton' ? 0 : 50;
    const defaultStep = leagueSport === 'badminton' ? 0 : 10;

    const findCategoryMatch = (rawLabel) => {
        const key = normalizeCategoryLookupKey(rawLabel);
        if (!key) return null;
        return categories.find(c => normalizeCategoryLookupKey(c.id) === key || normalizeCategoryLookupKey(c.name) === key) || null;
    };

    const ensureCategory = (rawLabel) => {
        const trimmed = String(rawLabel || '').trim();
        if (!trimmed) return null;
        const existing = findCategoryMatch(trimmed);
        if (existing) return existing;
        if (!allowCreateCategories) return null;
        const newId = trimmed.toUpperCase().replace(/\s+/g, '_').replace(/[^A-Z0-9_-]/g, '').slice(0, 40) || ('CAT_' + Math.random().toString(36).slice(2, 6).toUpperCase());
        const created = { id: newId, name: trimmed.slice(0, 80), base: defaultBase, increment: defaultStep, teamAddLimit: 0 };
        categories.push(created);
        return created;
    };

    const entries = [];
    const unmatchedCategories = new Set();

    const headerIsName = (h) => ['name', 'player', 'playername', 'fullname', 'student', 'studentname', 'participant', 'member'].includes(h);
    const headerIsCat = (h) => ['category', 'cat', 'tier', 'set', 'group', 'pool', 'division'].includes(h);
    const headerIsPos = (h) => ['position', 'positions', 'role', 'roles', 'playstyle'].includes(h);
    const headerIsPrice = (h) => ['price', 'base', 'baseprice', 'cost', 'amount'].includes(h);
    const headerIsJersey = (h) => ['jersey', 'jerseyno', 'jerseynumber', 'number', 'no', 'kit', 'kitnumber', 'shirt', 'shirtno'].includes(h);
    const isFooterMarkerRow = (row) => {
        const firstToken = normalizeHeaderToken(row[0]);
        const tokens = row.map(c => normalizeHeaderToken(c)).filter(Boolean);
        if (!tokens.length) return false;
        if (/^(auctionsummary|summary|totals|grandtotal)$/.test(firstToken)) return true;
        if (tokens.includes('teammanager') || (firstToken === 'position' && tokens.includes('players'))) return true;
        return false;
    };

    for (const sheet of (sheets || [])) {
        const rows = (sheet.rows || []).filter(r => Array.isArray(r) && r.some(c => String(c || '').trim() !== ''));
        if (!rows.length) continue;

        const firstRow = rows[0].map(c => normalizeHeaderToken(c));
        const nameIdx = firstRow.findIndex(headerIsName);
        const catIdx = firstRow.findIndex(headerIsCat);
        const posIdx = firstRow.findIndex(headerIsPos);
        const priceIdx = firstRow.findIndex(headerIsPrice);
        const jerseyIdx = firstRow.findIndex(headerIsJersey);
        const hasHeader = nameIdx !== -1 || catIdx !== -1 || posIdx !== -1 || priceIdx !== -1 || jerseyIdx !== -1;

        if (targetCategory) {
            const startIdx = hasHeader ? 1 : 0;
            const effectiveNameIdx = nameIdx !== -1 ? nameIdx : 0;
            for (let r = startIdx; r < rows.length; r++) {
                const row = rows[r];
                if (isFooterMarkerRow(row)) break;
                const rawName = (row[effectiveNameIdx] || row.find(c => c && c.trim()) || '').trim().slice(0, 100);
                if (!rawName) continue;
                const rawPos = posIdx !== -1 ? row[posIdx] : '';
                const rawPrice = priceIdx !== -1 ? Number(row[priceIdx]) : NaN;
                const rawJersey = jerseyIdx !== -1 ? row[jerseyIdx] : '';
                entries.push({ categoryId: targetCategory, name: rawName, rawPositions: rawPos, jerseyNumber: sanitizeJerseyNumber(rawJersey), price: Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : null });
            }
            continue;
        }

        if (nameIdx !== -1 && catIdx !== -1) {
            let carryCategory = '';
            for (let r = 1; r < rows.length; r++) {
                const row = rows[r];
                if (isFooterMarkerRow(row)) break;
                const rawName = String(row[nameIdx] || '').trim().slice(0, 100);
                if (!rawName) continue;
                const rawCatCell = String(row[catIdx] || '').trim();
                const catLabel = rawCatCell || carryCategory || (!/^sheet\d+$/i.test(sheet.name) ? sheet.name : '');
                if (rawCatCell) carryCategory = rawCatCell;
                const resolvedCat = ensureCategory(catLabel);
                if (!resolvedCat) {
                    if (catLabel) unmatchedCategories.add(catLabel);
                    continue;
                }
                const rawPos = posIdx !== -1 ? row[posIdx] : '';
                const rawPrice = priceIdx !== -1 ? Number(row[priceIdx]) : NaN;
                const rawJersey = jerseyIdx !== -1 ? row[jerseyIdx] : '';
                entries.push({ categoryId: resolvedCat.id, name: rawName, rawPositions: rawPos, jerseyNumber: sanitizeJerseyNumber(rawJersey), price: Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : null });
            }
            continue;
        }

        // Check column-wise categories (e.g. col headers = Platinum | Gold | Silver)
        const nonEmptyHeaders = rows[0].map((c, idx) => ({ raw: String(c || '').trim(), idx })).filter(h => h.raw !== '');
        const matchedHeaderCols = nonEmptyHeaders.filter(h => findCategoryMatch(h.raw));
        if (nameIdx === -1 && catIdx === -1 && (matchedHeaderCols.length >= 1 || (allowCreateCategories && nonEmptyHeaders.length >= 2))) {
            const colCats = new Map();
            nonEmptyHeaders.forEach(({ raw, idx }) => {
                const cat = ensureCategory(raw);
                if (cat) colCats.set(idx, cat.id);
                else unmatchedCategories.add(raw);
            });
            for (let r = 1; r < rows.length; r++) {
                const row = rows[r];
                colCats.forEach((catId, colIdx) => {
                    const rawName = String(row[colIdx] || '').trim().slice(0, 100);
                    if (rawName) entries.push({ categoryId: catId, name: rawName, rawPositions: '', jerseyNumber: '', price: null });
                });
            }
            continue;
        }

        // Otherwise resolve category from sheet name (or single-category fallback)
        let sheetCat = findCategoryMatch(sheet.name);
        if (!sheetCat && allowCreateCategories && sheet.name && !/^sheet\d+$/i.test(sheet.name.trim())) {
            sheetCat = ensureCategory(sheet.name);
        }
        if (!sheetCat && categories.length === 1) {
            sheetCat = categories[0];
        }
        if (!sheetCat) {
            if (sheet.name) unmatchedCategories.add(sheet.name);
            continue;
        }
        const startIdx = hasHeader ? 1 : 0;
        const effectiveNameIdx = nameIdx !== -1 ? nameIdx : 0;
        for (let r = startIdx; r < rows.length; r++) {
            const row = rows[r];
            const rawName = String(row[effectiveNameIdx] || row.find(c => c && c.trim()) || '').trim().slice(0, 100);
            if (!rawName) continue;
            const rawPos = posIdx !== -1 ? row[posIdx] : '';
            const rawPrice = priceIdx !== -1 ? Number(row[priceIdx]) : NaN;
            const rawJersey = jerseyIdx !== -1 ? row[jerseyIdx] : '';
            entries.push({ categoryId: sheetCat.id, name: rawName, rawPositions: rawPos, jerseyNumber: sanitizeJerseyNumber(rawJersey), price: Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : null });
        }
    }

    return { entries, unmatchedCategories: Array.from(unmatchedCategories), categories };
}

function getTeamCategoryPurchases(team, catId) {
    const val = team?.purchases?.[catId];
    if (Array.isArray(val)) return val.filter(Boolean);
    if (typeof val === 'string' && val.trim()) return [val.trim()];
    return [];
}

function teamHasPurchasedPlayer(team, catId, playerName) {
    return getTeamCategoryPurchases(team, catId).includes(playerName);
}

function getAllTeamPurchases(team) {
    const list = [];
    Object.entries(team?.purchases || {}).forEach(([catId, val]) => {
        if (Array.isArray(val)) {
            val.filter(Boolean).forEach(name => list.push({ cat: catId, name }));
        } else if (typeof val === 'string' && val.trim()) {
            list.push({ cat: catId, name: val.trim() });
        }
    });
    return list;
}

function addTeamPurchase(team, catId, playerName, sport = 'cricket') {
    team.purchases = team.purchases || {};
    if (sport === 'cricket') {
        team.purchases[catId] = playerName;
    } else {
        const existing = getTeamCategoryPurchases(team, catId);
        if (!existing.includes(playerName)) existing.push(playerName);
        team.purchases[catId] = existing;
    }
}

function removeTeamPurchase(team, catId, playerName) {
    if (!team?.purchases?.[catId]) return false;
    const val = team.purchases[catId];
    if (Array.isArray(val)) {
        const next = val.filter(n => n !== playerName);
        if (next.length === val.length) return false;
        if (next.length) team.purchases[catId] = next;
        else delete team.purchases[catId];
        return true;
    }
    if (val === playerName) {
        delete team.purchases[catId];
        return true;
    }
    return false;
}

function getTeamFootballPositionCounts(team, league) {
    const counts = { Forward: 0, Midfield: 0, Defense: 0, 'Goal Keeper': 0 };
    const limits = sanitizePositionLimits(team?.positionLimits);
    const acquired = getAllTeamPurchases(team);
    const players = acquired.map(({ cat, name }) => {
        const p = (league?.playersSnapshot?.[cat] || []).find(x => x.name === name);
        return normalizeFootballPositions(p?.positions || p?.position || []);
    });
    players.filter(posList => posList.length === 1).forEach(([pos]) => {
        counts[pos] = (counts[pos] || 0) + 1;
    });
    players.filter(posList => posList.length > 1).forEach(posList => {
        const openSlot = posList.find(pos => limits[pos] === null || counts[pos] < limits[pos]);
        const target = openSlot || posList[0];
        counts[target] = (counts[target] || 0) + 1;
    });
    return { counts, limits };
}

function canTeamAddFootballPlayer(team, playerPositions, league) {
    const positions = normalizeFootballPositions(playerPositions);
    if (!positions.length) return { ok: true };
    const { counts, limits } = getTeamFootballPositionCounts(team, league);
    const openPos = positions.find(pos => limits[pos] === null || counts[pos] < limits[pos]);
    if (openPos) return { ok: true, slot: openPos, counts, limits };
    return {
        ok: false,
        counts,
        limits,
        msg: `Position limit reached for ${team.name} (${positions.map(p => `${p}: ${counts[p]}/${limits[p]}`).join(', ')})`
    };
}

function getDefaultBadmintonDraft() {
    return { phase: 'idle', order: [], turnIndex: 0, round: 1, maxPicksPerTeam: null, picks: [] };
}

function sanitizeImageUrl(url) {
    if (typeof url !== 'string') return '';
    const trimmed = url.trim();
    if (!trimmed) return '';
    if (/^https?:\/\//i.test(trimmed) || /^\/[^/]/.test(trimmed) || /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
        return trimmed;
    }
    return '';
}

const app = express();
app.disable('x-powered-by');
const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 0;

// Flexible CORS and baseline protective HTTP headers
app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
        res.header("Access-Control-Allow-Origin", origin);
    } else {
        res.header("Access-Control-Allow-Origin", "*");
    }
    res.header("Access-Control-Allow-Credentials", "true");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.header("X-Content-Type-Options", "nosniff");
    res.header("X-Frame-Options", "SAMEORIGIN");
    res.header("Referrer-Policy", "strict-origin-when-cross-origin");
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }
    next();
});

// Serve static assets and index.html if accessed directly
app.get(['/', '/index.html'], (req, res) => {
    if (req.path === '/' && process.env.RENDER === 'true') return res.sendFile(path.join(__dirname, 'status.html'));
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    res.type('html').send(html.replace('<!-- auction-server-config -->',
        '<script>window.AUCTION_BACKEND_URL = location.origin;</script>'));
});
// Serve only explicit public assets; local tournament storage stays private.
app.get('/hammer.wav',(req,res)=>res.sendFile(path.join(__dirname,'..','hammer.wav')));
app.get('/hammer.png',(req,res)=>res.sendFile(path.join(__dirname,'..','hammer.png')));

const io = new Server(server, {
    pingInterval: 15000,
    pingTimeout: 60000,
    connectTimeout: 45000,
    maxHttpBufferSize: 10 * 1024 * 1024,
    allowEIO3: true,
    cors: {
        origin: (origin, callback) => {
            // Allow all origins (reflection) so deployed frontend can connect from anywhere
            callback(null, true);
        },
        methods: ["GET", "POST"],
        credentials: true
    }
});

const PORT = process.env.PORT || 3000;

// =========================================================
// MULTI-HOST / MULTI-TENANT ISOLATION STORAGE
// =========================================================
let MANAGERS = { 'admin': 'admin' };
let LEAGUES = {};
const DELETING_ROOMS = new Set();

function findManagerKey(hostId) {
    if (!hostId) return null;
    const target = hostId.toString().trim().toLowerCase();
    if (target === 'admin') {
        const adminKey = Object.keys(MANAGERS).find(k => k.toLowerCase() === 'admin');
        return adminKey || 'admin';
    }
    const match = Object.keys(MANAGERS).find(k => k.toLowerCase() === target);
    return match || null;
}

function createCleanLeague(sport = 'cricket') {
    const normalizedSport = normalizeSport(sport);
    const defaultCategories = normalizedSport === 'football'
        ? [
            { id: 'PLATINUM', name: 'Platinum', base: 50, increment: 10 },
            { id: 'GOLD', name: 'Gold', base: 30, increment: 5 },
            { id: 'SILVER', name: 'Silver', base: 20, increment: 5 }
        ]
        : normalizedSport === 'badminton'
            ? [{ id: 'POOL', name: 'Players Pool', base: 0, increment: 0 }]
            : [
                { id: 'CAT_BAT', name: 'Batsmen', base: 50, increment: 10 },
                { id: 'CAT_BOWL', name: 'Fast Bowlers', base: 50, increment: 10 },
                { id: 'CAT_ALL', name: 'All-Rounders', base: 70, increment: 10 },
                { id: 'CAT_WK', name: 'Wicket Keepers', base: 40, increment: 10 }
            ];
    return {
        sport: normalizedSport,
        teams: [],
        categories: defaultCategories,
        playersSnapshot: {
            CAT_BAT: [
                { name: 'Virat Kohli', image: '' },
                { name: 'Rohit Sharma', image: '' }
            ],
            CAT_BOWL: [
                { name: 'Jasprit Bumrah', image: '' },
                { name: 'Mitchell Starc', image: '' }
            ],
            CAT_ALL: [
                { name: 'Hardik Pandya', image: '' },
                { name: 'Ravindra Jadeja', image: '' }
            ],
            CAT_WK: [
                { name: 'MS Dhoni', image: '' },
                { name: 'Rishabh Pant', image: '' }
            ]
        },
        activeBids: {},
        activeBidders: {},
        previousOwners: {},
        soldPrices: {},
        directSigns: {},
        rtmEvents: {},
        rtmImpactLocks: {},
        schedule: { teamNumbers: {}, matches: [] },
        lotteryQueue: [],
        lotteryMode: 'global',
        lotteryCategory: null,
        unsoldPlayers: {},
        biddingActive: false,
        codeShuffleActive: false,
        currentActivePlayer: null,
        pickedPlayerCode: null,
        config: { impactAmount: 0 },
        rtmState: null,
        badmintonDraft: getDefaultBadmintonDraft()
    };
}

const DIRTY_ROOMS = new Set();
function markRoomDirty(hostId) {
    if (!hostId) return;
    const target = hostId.toString().trim().toLowerCase();
    const existingKey = Object.keys(LEAGUES).find(k => k.toLowerCase() === target);
    if (existingKey && LEAGUES[existingKey]?.room) {
        DIRTY_ROOMS.add(existingKey);
    }
}

function getLeague(hostId) {
    const raw = (hostId || 'admin').toString().trim();
    const target = raw.toLowerCase();
    const existingKey = Object.keys(LEAGUES).find(k => k.toLowerCase() === target);
    const key = existingKey || raw;
    if (!LEAGUES[key]) {
        if (key.toLowerCase() === 'admin') {
            LEAGUES[key] = (typeof STATE !== 'undefined' && STATE) ? STATE : createCleanLeague();
        } else {
            LEAGUES[key] = createCleanLeague();
        }
    }
    if (LEAGUES[key]?.room) DIRTY_ROOMS.add(key);
    return LEAGUES[key];
}

function broadcastLeagueUpdate(hostId, league) {
    const rawHost = hostId || 'admin';
    markRoomDirty(rawHost);
    const canonicalKey = rawHost.toString().trim().toLowerCase();
    const publicStatePayload = publicState(league, false);
    const adminStatePayload = publicState(league, true);
    const safeTeams = (league.teams || []).map(({ password, ...t }) => t);

    // 1. Emit safe state to public participants in this host
    io.to(`host:${canonicalKey}`).emit('state:updated', publicStatePayload);


    // 2. Emit full state (passwords preserved) to admin room
    io.to(`admin:${canonicalKey}`).emit('state:updated', adminStatePayload);

    // 3. If default admin host, also emit globally
    if (canonicalKey === 'admin') {
        io.to('host:admin').emit('state:updated', publicStatePayload);
    }
}


app.get('/api/health', (req, res) => {
    const roomsCount = Object.values(LEAGUES).filter(l => l && l.room).length;
    res.status(200).json({ ok: true, status: 'Server is running', service: 'Auction Socket Backend', uptime: Math.floor(process.uptime()), storageMode: db ? 'firestore' : 'local-file', persistenceReady: DOC_REF ? firestoreLoadedOk : true, roomsCount, timestamp: Date.now() });
});

app.get('/api/verify-host/:hostId', (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    const rawHost = (req.params.hostId || '').trim();
    if (!rawHost) {
        return res.status(400).json({ ok: false, notFound: true, error: 'Host ID required' });
    }
    const foundManager = findManagerKey(rawHost);
    const isRegistered = !!foundManager || rawHost.toLowerCase() === 'admin';
    if (!isRegistered) {
        return res.status(404).json({ ok: false, notFound: true, hostId: rawHost });
    }
    const canonicalHost = foundManager || rawHost;
    const hostLeague = getLeague(canonicalHost);
    const safeTeams = (hostLeague.teams || []).map(({ password, ...t }) => t);
    return res.status(200).json({
        ok: true,
        notFound: false,
        hostId: canonicalHost,
        teams: safeTeams
    });
});

app.get(['/status', '/status.html'], (req, res) => res.sendFile(path.join(__dirname, 'status.html')));

let db = null;
let DOC_REF = null;

try {
  let credential;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    try {
      const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      credential = admin.credential.cert(sa);
    } catch (_) {
      if (fs.existsSync(process.env.FIREBASE_SERVICE_ACCOUNT)) {
        credential = admin.credential.cert(require(process.env.FIREBASE_SERVICE_ACCOUNT));
      }
    }
  } else if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
    credential = admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    });
  }

  const storageBucket = process.env.FIREBASE_STORAGE_BUCKET || (process.env.FIREBASE_PROJECT_ID ? `${process.env.FIREBASE_PROJECT_ID}.appspot.com` : undefined);

  if (credential) {
    admin.initializeApp({
      credential,
      storageBucket: storageBucket || undefined
    });
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    try {
      admin.initializeApp({
        storageBucket: storageBucket || undefined
      });
    } catch (_) {}
  }
} catch (error) {
  console.error("Firebase initialization error:", error.message);
}

let bucket = null;
let ROOMS_COL = null;
let firestoreLoadedOk = false;
if (admin.apps.length > 0) {
  db = admin.firestore();
  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch (_) {}
  DOC_REF = db.collection('auction_data').doc('current_state');
  ROOMS_COL = db.collection('auction_rooms');
  try {
    bucket = admin.storage().bucket();
    console.log("✅ Firebase Storage connected successfully.");
  } catch (e) {
    console.warn("⚠️ Firebase Storage bucket initialization note:", e.message);
  }
} else {
  console.warn("⚠️ Firebase credentials missing or invalid. Using local file storage.");
  DOC_REF = null;
}

// Dedicated Helper: Permanently purge player image assets from Firebase Storage
async function deletePlayersFromFirebaseStorage(playerList = []) {
    if (!admin.apps || admin.apps.length === 0) return;
    try {
        let storageBucket = bucket;
        if (!storageBucket) {
            try { storageBucket = admin.storage().bucket(); } catch (_) {}
        }
        if (!storageBucket) return;

        const filePathsToDelete = new Set();

        (playerList || []).forEach(p => {
            if (p && p.image && typeof p.image === 'string') {
                const img = p.image.trim();
                if (img.includes('firebasestorage.googleapis.com')) {
                    try {
                        const urlObj = new URL(img);
                        const match = urlObj.pathname.match(/\/o\/(.+)$/);
                        if (match && match[1]) {
                            filePathsToDelete.add(decodeURIComponent(match[1]));
                        }
                    } catch (_) {}
                } else if (img.startsWith('gs://')) {
                    const parts = img.replace('gs://', '').split('/');
                    parts.shift(); // remove bucket name
                    filePathsToDelete.add(parts.join('/'));
                } else if (img.startsWith('/players/') || img.startsWith('players/')) {
                    filePathsToDelete.add(img.replace(/^\/+/, ''));
                }
            }
        });

        // Delete individually identified player image files
        for (const filePath of filePathsToDelete) {
            try {
                const file = storageBucket.file(filePath);
                const [exists] = await file.exists();
                if (exists) {
                    await file.delete();
                    console.log(`[Firebase Storage] Deleted player asset: ${filePath}`);
                }
            } catch (err) {
                console.warn(`[Firebase Storage] Note deleting ${filePath}:`, err.message);
            }
        }

        // Also sweep any files under 'players/' prefix in Firebase Storage bucket
        try {
            const [files] = await storageBucket.getFiles({ prefix: 'players/' });
            if (files && files.length > 0) {
                for (const file of files) {
                    try {
                        await file.delete();
                        console.log(`[Firebase Storage] Swept player file: ${file.name}`);
                    } catch (_) {}
                }
            }
        } catch (err) {
            // Non-fatal if bucket does not have players/ prefix or list fails
        }
    } catch (e) {
        console.warn("[Firebase Storage] Global purge note:", e.message);
    }
}


let TIMERS = {}; // hostId -> { paused, time, interval }
function getHostTimer(hostId) {
    const raw = (hostId || 'admin').toString().trim();
    const target = raw.toLowerCase();
    const existingKey = Object.keys(TIMERS).find(k => k.toLowerCase() === target);
    const key = existingKey || raw;
    if (!TIMERS[key]) {
        TIMERS[key] = { paused: false, time: 30, interval: null };
    }
    return TIMERS[key];
}

let STATE = { 
    teams: [], categories: [], playersSnapshot: {}, activeBids: {}, activeBidders: {}, previousOwners: {}, soldPrices: {}, directSigns: {}, rtmEvents: {}, rtmImpactLocks: {}, managers: {}, currentActivePlayer: null, config: { impactAmount: 0 }, rtmState: null,
    lotteryQueue: [], lotteryMode: 'global', lotteryCategory: null, unsoldPlayers: {}, biddingActive: false, codeShuffleActive: false,
    schedule: { teamNumbers: {}, matches: [] }
};
LEAGUES['admin'] = STATE;

function publicState(state, forAdmin = false) {
    if (!state) return state;
    const { managers, room, ...safe } = state;
    if(room) { const {viewerPassword, ...info}=room; safe.room=info; }
    if (!forAdmin && safe.teams && Array.isArray(safe.teams)) {
        safe.teams = safe.teams.map(t => {
            if (!t) return t;
            const { password, ...safeTeam } = t;
            return safeTeam;
        });
    }
    return safe;
}

let TIMER_STATE = { paused: false, time: 30 };
TIMERS['admin'] = TIMER_STATE;
let serverTimerInterval = null;
const PLAYER_REVEAL_DELAY_MS = 350;

function markPlayerUnsoldInternal(category, name, hostId) {
    const rawHost = hostId || 'admin';
    const hostKey = rawHost.toString().toLowerCase();
    const league = getLeague(rawHost);
    const key = `${category}:${name}`;
    if (!league.unsoldPlayers) league.unsoldPlayers = {};
    league.unsoldPlayers[key] = true;
    
    // Filter unsold player from lotteryQueue during regular round so they wait for the Unsold Round
    if (league.lotteryQueue) {
        league.lotteryQueue = league.lotteryQueue.filter(p => !(p.category === category && p.name === name));
        if (league.unsoldRoundActive) {
            const cat = (league.categories || []).find(c => c.id === category);
            const pObj = ((league.playersSnapshot && league.playersSnapshot[category]) || []).find(p => p.name === name);
            if (cat && pObj) {
                const usedCodes = new Set(league.lotteryQueue.map(p => p.code).filter(Boolean));
                league.lotteryQueue.push({ category: cat.id, name: pObj.name, base: cat.base, image: pObj.image, positions: normalizePlayerPositions(pObj.positions || pObj.position), code: makePlayerCode(cat.id, pObj.name, usedCodes), isUnsold: true });
            }
        }
    }

    league.currentActivePlayer = null;
    league.pickedPlayerCode = null;
    league.biddingActive = false;

    const timer = getHostTimer(rawHost);
    timer.paused = false;
    timer.time = 30;
    if (timer.interval) {
        clearInterval(timer.interval);
        timer.interval = null;
    }

    if (hostKey === 'admin') {
        STATE.unsoldPlayers = league.unsoldPlayers;
        STATE.lotteryQueue = league.lotteryQueue;
        STATE.currentActivePlayer = null;
        STATE.pickedPlayerCode = null;
        STATE.biddingActive = false;
        TIMER_STATE = { paused: false, time: 30 };
        if (serverTimerInterval) {
            clearInterval(serverTimerInterval);
            serverTimerInterval = null;
        }
        io.to('host:admin').emit('popup:close');
        io.to('host:admin').emit('player:unsold', { category, name });
        io.to('host:admin').emit('state:updated', publicState(STATE));
    }

    io.to(`host:${hostKey}`).emit('popup:close');
    io.to(`host:${hostKey}`).emit('player:unsold', { category, name });
    io.to(`host:${hostKey}`).emit('state:updated', publicState(league));
    immediateSaveToFirebase();
}

function startHostTimer(hostId, initialSeconds) {
    const rawHost = (hostId || 'admin').toString().trim();
    const hostKey = rawHost.toLowerCase();
    const league = getLeague(rawHost);
    if (!league.currentActivePlayer) return;
    const timer = getHostTimer(rawHost);

    league.biddingActive = true;
    if (hostKey === 'admin') STATE.biddingActive = true;

    timer.paused = false;
    if (initialSeconds !== undefined && !isNaN(Number(initialSeconds))) {
        timer.time = Number(initialSeconds);
    } else if (timer.time <= 0) {
        timer.time = 30;
    }

    if (timer.interval) {
        clearInterval(timer.interval);
        timer.interval = null;
    }

    timer.interval = setInterval(() => {
        if (timer.paused) return;
        timer.time--;
        const syncPayload = { paused: timer.paused, time: timer.time };
        io.to(`host:${hostKey}`).emit('timer:sync', syncPayload);
        if (hostKey === 'admin') {
            TIMER_STATE = syncPayload;
            io.to('host:admin').emit('timer:sync', syncPayload);
        }

        if (timer.time <= 0) {
            clearInterval(timer.interval);
            timer.interval = null;
            handleTimerExpiration(rawHost);
        }
    }, 1000);

    const syncPayload = { paused: timer.paused, time: timer.time };
    io.to(`host:${hostKey}`).emit('bidding:started');
    io.to(`host:${hostKey}`).emit('timer:sync', syncPayload);
    if (hostKey === 'admin') {
        TIMER_STATE = syncPayload;
        io.to('host:admin').emit('bidding:started');
        io.to('host:admin').emit('timer:sync', syncPayload);
    }
}

function pauseHostTimer(hostId, customTime) {
    const rawHost = (hostId || 'admin').toString().trim();
    const hostKey = rawHost.toLowerCase();
    const timer = getHostTimer(rawHost);
    timer.paused = true;
    if (customTime !== undefined && !isNaN(Number(customTime))) {
        timer.time = Number(customTime);
    }
    if (timer.interval) {
        clearInterval(timer.interval);
        timer.interval = null;
    }
    const syncPayload = { paused: true, time: timer.time };
    io.to(`host:${hostKey}`).emit('timer:sync', syncPayload);
    if (hostKey === 'admin') {
        TIMER_STATE = syncPayload;
        io.to('host:admin').emit('timer:sync', syncPayload);
    }
}

function pauseServerTimer(hostId) {
    pauseHostTimer(hostId || 'admin');
}

function handleTimerExpiration(rawHost) {
    const hostKey = rawHost.toString().toLowerCase();
    const league = getLeague(rawHost);
    const timer = getHostTimer(rawHost);
    timer.paused = true;
    timer.time = 0;
    if (timer.interval) {
        clearInterval(timer.interval);
        timer.interval = null;
    }

    if (league.currentActivePlayer) {
        const p = league.currentActivePlayer;
        const key = `${p.category}:${p.name}`;
        const highBidder = league.activeBidders ? league.activeBidders[key] : null;
        const hasTeamBid = highBidder && highBidder !== 'ADMIN' && (league.teams || []).some(t => t.id === highBidder);
        const isAdminAdjusted = !!p.adminAdjusted || highBidder === 'ADMIN';
        const finalPrice = Number(league.activeBids?.[key]) || Number(p.currentPrice) || Number(p.base) || 0;

        if (hasTeamBid) {
            // High bidder is an enrolled franchise
            const soldSuccess = executeSale({
                category: p.category,
                name: p.name,
                price: finalPrice,
                teamId: highBidder,
                isDirect: false,
                isRTM: false
            }, rawHost);
            if (soldSuccess) {
                const team = (league.teams || []).find(t => t.id === highBidder);
                const toastMsg = `⏱️ Time's up! ${p.name} SOLD to ${team ? team.name : highBidder} @ ৳${finalPrice}!`;
                io.to(`host:${hostKey}`).emit('admin:toast', { msg: toastMsg });
                if (hostKey === 'admin') io.to('host:admin').emit('admin:toast', { msg: toastMsg });
            }
        } else if (isAdminAdjusted) {
            // Keep stage open so admin can award to chosen franchise or mark unsold
            const syncPayload = { paused: true, time: 0 };
            io.to(`host:${hostKey}`).emit('timer:sync', syncPayload);
            io.to(`host:${hostKey}`).emit('timer:times_up_admin_choice', {
                category: p.category,
                name: p.name,
                price: finalPrice,
                adminAdjusted: true
            });
            const toastMsg = `⏱️ Time's up! Admin adjusted price to ৳${finalPrice} — choose franchise or mark unsold.`;
            io.to(`host:${hostKey}`).emit('admin:toast', { msg: toastMsg });
            if (hostKey === 'admin') {
                TIMER_STATE = syncPayload;
                io.to('host:admin').emit('timer:sync', syncPayload);
                io.to('host:admin').emit('timer:times_up_admin_choice', { category: p.category, name: p.name, price: finalPrice, adminAdjusted: true });
                io.to('host:admin').emit('admin:toast', { msg: toastMsg });
            }
        } else {
            // No bids and no admin increase -> mark player unsold automatically!
            markPlayerUnsoldInternal(p.category, p.name, rawHost);
            const toastMsg = `⏱️ Time's up! ${p.name} marked UNSOLD (no bids placed)`;
            io.to(`host:${hostKey}`).emit('admin:toast', { msg: toastMsg });
            if (hostKey === 'admin') io.to('host:admin').emit('admin:toast', { msg: toastMsg });
        }
    }
}

function codeSeed(category, name) {
    return `${category || ''}:${name || ''}`.toUpperCase();
}

function hashCode(input) {
    let hash = 0;
    for (let i = 0; i < input.length; i++) {
        hash = ((hash << 5) - hash + input.charCodeAt(i)) >>> 0;
    }
    return hash.toString(36).toUpperCase();
}

function makePlayerCode(category, name, usedCodes) {
    const catPart = String(category || 'XX').replace(/[^A-Z0-9]/gi, '').toUpperCase().padEnd(2, 'X').slice(0, 2);
    const seed = codeSeed(category, name);
    let attempt = 0;
    let code = '';
    do {
        const suffix = hashCode(`${seed}:${attempt}`).padStart(3, '0');
        code = `${catPart}${suffix}`.slice(0, 4);
        attempt++;
    } while (usedCodes.has(code) && attempt < 100);
    usedCodes.add(code);
    return code;
}

function buildShufflePool(targetLeague, onlyCategory = null) {
    const league = targetLeague || STATE;
    const usedCodes = new Set();
    const pool = [];
    const unsoldPool = [];
    const cats = onlyCategory
        ? (league.categories || []).filter(c => c.id === onlyCategory)
        : (league.categories || []);
    cats.forEach(cat => {
        const players = (league.playersSnapshot && league.playersSnapshot[cat.id]) || [];
        players.forEach(p => {
            const key = `${cat.id}:${p.name}`;
            let isSold = false;
            (league.teams || []).forEach(t => { if (teamHasPurchasedPlayer(t, cat.id, p.name)) isSold = true; });
            if (!isSold) {
                const entry = {
                    category: cat.id,
                    name: p.name,
                    base: cat.base,
                    image: p.image,
                    jerseyNumber: sanitizeJerseyNumber(p.jerseyNumber),
                    positions: normalizePlayerPositions(p.positions || p.position),
                    code: makePlayerCode(cat.id, p.name, usedCodes),
                    isUnsold: !!(league.unsoldPlayers && league.unsoldPlayers[key])
                };
                if (entry.isUnsold) unsoldPool.push(entry);
                else pool.push(entry);
            }
        });
    });
    return { pool, unsoldPool };
}

const LOCAL_STATE_FILE = process.env.AUCTION_DATA_FILE || path.join(__dirname,'auction-data.local.json');
function saveLocalState(){
    const dir = path.dirname(LOCAL_STATE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const target=LOCAL_STATE_FILE+'.tmp';
    fs.writeFileSync(target,JSON.stringify({managers:MANAGERS,leagues:LEAGUES,defaultLeague:STATE}),{mode:0o600});
    fs.renameSync(target,LOCAL_STATE_FILE);
}
async function persistFirestoreState({ roomId = null, deleteRoomId = null } = {}) {
    LEAGUES['admin'] = STATE;
    if (ROOMS_COL) {
        if (deleteRoomId) {
            await ROOMS_COL.doc(deleteRoomId).delete();
            DIRTY_ROOMS.delete(deleteRoomId);
        }
        if (roomId) DIRTY_ROOMS.add(roomId);
        const dirtyIds = Array.from(DIRTY_ROOMS);
        for (const id of dirtyIds) {
            if (LEAGUES[id]?.room) {
                await ROOMS_COL.doc(id).set({
                    managerHash: MANAGERS[id] || null,
                    league: LEAGUES[id],
                    updatedAt: Date.now()
                });
            }
            DIRTY_ROOMS.delete(id);
        }
    }
    if (DOC_REF && firestoreLoadedOk) {
        try {
            await DOC_REF.set({ managers: MANAGERS, leagues: LEAGUES, defaultLeague: STATE });
        } catch (e) {
            // Keep per-room documents authoritative even if legacy single document fails (e.g. >1 MiB)
            console.error("Firebase Legacy State Save Error:", e.message || e);
            if (!ROOMS_COL) throw e;
        }
    }
}
let firebaseSaveTimeout = null;
function debouncedSaveToFirebase() {
    if (firebaseSaveTimeout) clearTimeout(firebaseSaveTimeout);
    firebaseSaveTimeout = setTimeout(async () => {
        try {
            LEAGUES['admin'] = STATE;
            if(!DOC_REF) {saveLocalState();return;}
            await persistFirestoreState();
        } catch (e) {
            console.error("Firebase Save Error:", e);
        }
    }, 1500); 
}

async function immediateSaveToFirebase({ throwOnError = false, roomId = null, deleteRoomId = null } = {}) {
    try {
        LEAGUES['admin'] = STATE;
        if(!DOC_REF) {saveLocalState();return;}
        await persistFirestoreState({ roomId, deleteRoomId });
    } catch (e) {
        console.error("Firebase Save Error:", e);
        if (throwOnError) throw e;
    }
}

async function loadFromFirebase() {
    if(!DOC_REF){
        if(fs.existsSync(LOCAL_STATE_FILE)){
            const data=JSON.parse(fs.readFileSync(LOCAL_STATE_FILE,'utf8'));
            if (data.managers) MANAGERS=data.managers;
            if (data.leagues) LEAGUES=data.leagues;
            if (data.defaultLeague) { STATE=data.defaultLeague; LEAGUES['admin']=STATE; }
        }
        return;
    } 
    try { 
        const doc = await Promise.race([
            DOC_REF.get(),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Firebase load timed out")), 15000))
        ]); 
        firestoreLoadedOk = true;
        if (doc.exists) { 
            const data = doc.data();
            if (data.managers) MANAGERS = { ...MANAGERS, ...data.managers };
            if (data.leagues) {
                LEAGUES = data.leagues;
                const adminKey = Object.keys(LEAGUES).find(k => k.toLowerCase() === 'admin');
                if (adminKey && LEAGUES[adminKey]) STATE = LEAGUES[adminKey];
                else if (LEAGUES['admin']) STATE = LEAGUES['admin'];
            } else if (data.teams) {
                // Backward compatible legacy migration
                STATE = data;
                LEAGUES['admin'] = STATE;
            }
            if (!STATE.config) STATE.config = { impactAmount: 0 }; 
            if (!STATE.teams) STATE.teams = [];
            if (!STATE.categories) STATE.categories = [];
        } else {
            await DOC_REF.set({ managers: MANAGERS, leagues: LEAGUES, defaultLeague: STATE });
        }
    } catch (e) {
        firestoreLoadedOk = false;
        console.error("Firebase Load Error (auction_data/current_state):", e);
    }

    if (ROOMS_COL) {
        try {
            const snap = await Promise.race([
                ROOMS_COL.get(),
                new Promise((_, reject) => setTimeout(() => reject(new Error("Firebase rooms load timed out")), 15000))
            ]);
            const existingIdsInCollection = new Set();
            snap.forEach(roomDoc => {
                const rd = roomDoc.data();
                if (rd && rd.league && rd.league.room) {
                    LEAGUES[roomDoc.id] = rd.league;
                    if (rd.managerHash) MANAGERS[roomDoc.id] = rd.managerHash;
                    existingIdsInCollection.add(roomDoc.id);
                }
            });
            // Migrate any legacy rooms from current_state that are not yet in auction_rooms
            for (const [id, lg] of Object.entries(LEAGUES)) {
                if (lg && lg.room && !existingIdsInCollection.has(id)) {
                    DIRTY_ROOMS.add(id);
                }
            }
            if (DIRTY_ROOMS.size > 0) {
                await persistFirestoreState().catch(err => console.error("Firebase Room Migration Error:", err));
            }
        } catch (e) {
            console.error("Firebase Rooms Collection Load Error:", e);
        }
    }
}

function getFootballSlotReserve(team, activeCategory, activePlayerName, activePositions, league) {
    if (!team || !league) return 0;
    const { counts, limits } = getTeamFootballPositionCounts(team, league);
    const nextCounts = { ...counts };
    const posCheck = canTeamAddFootballPlayer(team, activePositions, league);
    if (!posCheck.ok) return 0;
    if (posCheck.slot) {
        nextCounts[posCheck.slot] = (nextCounts[posCheck.slot] || 0) + 1;
    }

    const need = {};
    let totalNeed = 0;
    for (const pos of FOOTBALL_POSITIONS) {
        const rem = limits[pos] !== null ? Math.max(0, limits[pos] - (nextCounts[pos] || 0)) : 0;
        need[pos] = rem;
        totalNeed += rem;
    }
    if (totalNeed <= 0) return 0;

    const soldKeys = new Set();
    (league.teams || []).forEach(t => {
        getAllTeamPurchases(t).forEach(({ cat, name }) => soldKeys.add(`${cat}:${name}`));
    });

    const cats = Array.isArray(league.categories) ? league.categories : (STATE.categories || []);
    const unsoldPool = [];
    cats.forEach(cat => {
        const catBase = Math.max(0, Number(cat.base) || 0);
        const list = (league.playersSnapshot && Array.isArray(league.playersSnapshot[cat.id])) ? league.playersSnapshot[cat.id] : [];
        list.forEach(p => {
            if (!p || !p.name) return;
            if (soldKeys.has(`${cat.id}:${p.name}`)) return;
            if (cat.id === activeCategory && activePlayerName && p.name === activePlayerName) return;
            unsoldPool.push({
                base: catBase,
                positions: normalizeFootballPositions(p.positions || p.position || [])
            });
        });
    });

    // Assign cheapest unsold players first (single-position specialists before multi-position) to remaining slots
    unsoldPool.sort((a, b) => {
        if (a.base !== b.base) return a.base - b.base;
        const aLen = a.positions.length || 99;
        const bLen = b.positions.length || 99;
        return aLen - bLen;
    });

    let reserve = 0;
    for (const p of unsoldPool) {
        if (totalNeed <= 0) break;
        const slot = p.positions.length
            ? p.positions.find(pos => need[pos] > 0)
            : FOOTBALL_POSITIONS.find(pos => need[pos] > 0);
        if (slot) {
            need[slot] -= 1;
            totalNeed -= 1;
            reserve += p.base;
        }
    }
    return reserve;
}

function getFootballCategoryAutoReserveTarget(league, categoryId, activePlayerName = null, activePositions = null) {
    if (!league || getLeagueSport(league) !== 'football' || !categoryId) return null;
    const cat = (league.categories || []).find(c => c.id === categoryId);
    const basePrice = Math.max(0, Number(cat?.base) || 0);
    const categoryPlayers = (league.playersSnapshot && Array.isArray(league.playersSnapshot[categoryId]))
        ? league.playersSnapshot[categoryId]
        : [];
    const soldInCat = new Set();
    (league.teams || []).forEach(t => {
        getTeamCategoryPurchases(t, categoryId).forEach(n => soldInCat.add(n));
    });
    const unacquiredCount = categoryPlayers.filter(p => p && p.name && !soldInCat.has(p.name)).length;
    if (unacquiredCount !== 1) return null;

    const unfulfilledTeams = (league.teams || []).filter(t => getTeamCategoryPurchases(t, categoryId).length === 0);
    if (unfulfilledTeams.length !== 1) return null;

    const candidate = unfulfilledTeams[0];
    if (!canTeamAddFootballPlayer(candidate, activePositions, league).ok) return null;
    const neededReserve = getFootballSlotReserve(candidate, categoryId, activePlayerName, activePositions, league);
    if ((Number(candidate.purse) || 0) - basePrice < neededReserve) return null;
    return candidate;
}

function getSaleReserve(team, activeCategory, league, activePlayerName = null, activePositions = null) {
    const sport = getLeagueSport(league);
    if (sport === 'cricket') {
        const cats = (league && Array.isArray(league.categories)) ? league.categories : (STATE.categories || []);
        return cats.reduce((total, cat) => {
            if (cat.id !== activeCategory && getTeamCategoryPurchases(team, cat.id).length === 0) {
                return total + (Number(cat.base) || 0);
            }
            return total;
        }, 0);
    }
    if (sport === 'football') {
        return getFootballSlotReserve(team, activeCategory, activePlayerName, activePositions, league);
    }
    return 0;
}

function isRTMImpactLocked(teamId, category, name, STATE = getLeague('admin')) {
    const key = `${category}:${name}`;
    return !!STATE.rtmImpactLocks && !!STATE.rtmImpactLocks[key] && !!STATE.rtmImpactLocks[key][teamId];
}

function validateRTMOffer({ category, name, rtmTeamId, rtmPrice }, STATE = getLeague('admin')) {
    const key = `${category}:${name}`;
    const sport = getLeagueSport(STATE);
    const team = STATE.teams.find(t => t.id === rtmTeamId);
    const cat = STATE.categories.find(c => c.id === category);
    if (!team) return { ok: false, msg: '❌ RTM Failed: team not found' };
    if (!cat) return { ok: false, msg: '❌ RTM Failed: category not found' };
    if (STATE.rtmState) return { ok: false, msg: '❌ RTM Failed: another RTM is already in progress' };
    if (team.rtmUsed) return { ok: false, msg: `❌ RTM Failed: ${team.name} already used RTM!` };
    if (!STATE.previousOwners || STATE.previousOwners[key] !== rtmTeamId) {
        return { ok: false, msg: `❌ RTM Failed: ${team.name} is not tagged to this player` };
    }
    if ((STATE.teams || []).some(t => teamHasPurchasedPlayer(t, category, name))) {
        return { ok: false, msg: `❌ RTM Failed: ${name} is already sold` };
    }
    if (sport === 'cricket' && getTeamCategoryPurchases(team, category).length > 0) {
        return { ok: false, msg: `❌ RTM Failed: ${team.name} already has a player from ${category}!` };
    }
    if (sport === 'football') {
        const playerObj = (STATE.playersSnapshot?.[category] || []).find(p => p.name === name);
        const posCheck = canTeamAddFootballPlayer(team, playerObj?.positions || playerObj?.position, STATE);
        if (!posCheck.ok) {
            return { ok: false, msg: `❌ RTM Failed: ${posCheck.msg}` };
        }
    }

    const inc = Number(cat.increment) || 0;
    if (inc <= 0) return { ok: false, msg: '❌ RTM Failed: category increment must be greater than 0' };

    const currentBid = Number(STATE.activeBids && STATE.activeBids[key]) || Number(cat.base) || 0;
    const price = Number(rtmPrice) || (currentBid + inc);
    const diff = price - currentBid;
    const isValidStep = diff > 0 && Math.abs((diff / inc) - Math.round(diff / inc)) < 0.000001;
    if (!isValidStep) {
        return { ok: false, msg: `❌ RTM Failed: amount must be greater than ৳${currentBid} in ৳${inc} steps` };
    }

    const activePlayerObj = (STATE.playersSnapshot?.[category] || []).find(p => p.name === name);
    const reserve = getSaleReserve(team, category, STATE, name, activePlayerObj?.positions || activePlayerObj?.position);
    const maxOffer = Math.max(0, (Number(team.purse) || 0) - reserve);
    if (price > maxOffer || Number(team.purse) < price) {
        return { ok: false, msg: `❌ RTM Failed: ${team.name} can enforce up to ৳${maxOffer}` };
    }

    return { ok: true, team, price, currentBid, inc, maxOffer };
}

function executeSale(data, hostId) {
    const rawHost = hostId || 'admin';
    const hostKey = rawHost.toString().toLowerCase();
    const league = getLeague(rawHost);
    const sport = getLeagueSport(league);
    const team = (league.teams || []).find(t => t.id === data.teamId);
    const validPrice = Number(data.price) || 0;

    if (team) {
        if ((league.teams || []).some(t => teamHasPurchasedPlayer(t, data.category, data.name))) {
            const err = `❌ Sale Failed: ${data.name} is already acquired!`;
            io.to(`host:${hostKey}`).emit('admin:toast', { msg: err });
            if (hostKey === 'admin') io.to('host:admin').emit('admin:toast', { msg: err });
            return false;
        }
        if (sport === 'cricket' && getTeamCategoryPurchases(team, data.category).length > 0) {
            const err = `❌ Sale Failed: ${team.name} already has a player from ${data.category}!`;
            io.to(`host:${hostKey}`).emit('admin:toast', { msg: err });
            if (hostKey === 'admin') io.to('host:admin').emit('admin:toast', { msg: err });
            return false;
        }
        let activeFootballPos = null;
        if (sport === 'football') {
            const playerObj = (league.playersSnapshot?.[data.category] || []).find(p => p.name === data.name);
            activeFootballPos = playerObj?.positions || playerObj?.position;
            const posCheck = canTeamAddFootballPlayer(team, activeFootballPos, league);
            if (!posCheck.ok) {
                const err = `❌ Sale Failed: ${posCheck.msg}`;
                io.to(`host:${hostKey}`).emit('admin:toast', { msg: err });
                if (hostKey === 'admin') io.to('host:admin').emit('admin:toast', { msg: err });
                return false;
            }
        }

        const requiredReserve = getSaleReserve(team, data.category, league, data.name, activeFootballPos);

        if ((Number(team.purse) - validPrice) < requiredReserve) {
            const err = `❌ Sale Failed: ${team.name} lacks reserve purse!`;
            io.to(`host:${hostKey}`).emit('admin:toast', { msg: err });
            if (hostKey === 'admin') io.to('host:admin').emit('admin:toast', { msg: err });
            return false;
        }
        if (Number(team.purse) < validPrice) {
            const err = `❌ Sale Failed: ${team.name} has insufficient funds!`;
            io.to(`host:${hostKey}`).emit('admin:toast', { msg: err });
            if (hostKey === 'admin') io.to('host:admin').emit('admin:toast', { msg: err });
            return false;
        }
        
        if (data.isDirect && !data.isRTM && !data.isAdminAward) {
            if (team.directSignUsed) {
                const err = `❌ Sale Failed: ${team.name} already used Direct Sign!`;
                io.to(`host:${hostKey}`).emit('admin:toast', { msg: err });
                if (hostKey === 'admin') io.to('host:admin').emit('admin:toast', { msg: err });
                return false;
            }
            team.directSignUsed = true;
            if (!league.directSigns) league.directSigns = {};
            league.directSigns[`${data.category}:${data.name}`] = true;
        }

        if (data.isRTM) {
            team.rtmUsed = true; 
            if (!league.rtmEvents) league.rtmEvents = {};
            league.rtmEvents[`${data.category}:${data.name}`] = true;
        }

        team.purse = Number(team.purse) - validPrice;
        addTeamPurchase(team, data.category, data.name, sport);
        if (!league.soldPrices) league.soldPrices = {};
        league.soldPrices[`${data.category}:${data.name}`] = validPrice;
        
        const bonus = Number((league.config && league.config.impactAmount) || 0);
        const soldKey = `${data.category}:${data.name}`;
        
        (league.teams || []).forEach(t => {
            if (t.impactActive && t.impactTarget === soldKey) {
                if(t.id === data.teamId) { t.impactActive = false; } 
                else { t.purse = Math.max(0, Number(t.purse) - bonus); t.impactActive = false; }
            }
        });
        
        league.currentActivePlayer = null;
        league.pickedPlayerCode = null;
        league.biddingActive = false;

        const timer = getHostTimer(rawHost);
        timer.paused = false;
        timer.time = 30;
        if (timer.interval) {
            clearInterval(timer.interval);
            timer.interval = null;
        }

        if (league.lotteryQueue && Array.isArray(league.lotteryQueue)) {
            league.lotteryQueue = league.lotteryQueue.filter(p => !(p.category === data.category && p.name === data.name));
        }

        if (hostKey === 'admin') {
            STATE.teams = league.teams;
            STATE.directSigns = league.directSigns;
            STATE.rtmEvents = league.rtmEvents;
            STATE.soldPrices = league.soldPrices;
            STATE.currentActivePlayer = null;
            STATE.pickedPlayerCode = null;
            STATE.biddingActive = false;
            STATE.lotteryQueue = league.lotteryQueue;
            TIMER_STATE = { paused: false, time: 30 };
            if (serverTimerInterval) {
                clearInterval(serverTimerInterval);
                serverTimerInterval = null;
            }
        }

        io.to(`host:${hostKey}`).emit('popup:close');
        io.to(`host:${hostKey}`).emit('player:sold', { payload: { ...data, price: validPrice }, teams: publicState(league).teams });
        broadcastLeagueUpdate(rawHost, league);

        if (hostKey === 'admin') {
            io.to('host:admin').emit('popup:close');
            io.to('host:admin').emit('player:sold', { payload: { ...data, price: validPrice }, teams: publicState(STATE).teams });
            io.to('host:admin').emit('state:updated', publicState(STATE));
        }

        immediateSaveToFirebase();
        return true;
    }
    return false;
}

io.on('connection', (socket) => {
    socket.on('status:ping', acknowledge => {
        if (typeof acknowledge === 'function') acknowledge({ ok: true });
    });
    socket.data.hostId = 'admin';
    // Join live channels only after authentication.
    // State is delivered only after room authentication.
    socket.use(([event],next) => {
        if(DELETING_ROOMS.has(socket.data.hostId) && !['status:ping','rooms:list'].includes(event))return;
        if(['team:activateImpact','rtm:lockImpact','rtm:invoke','rtm:respond','badminton:pick_player','players:import_excel'].includes(event)&&!['team','admin'].includes(socket.data.role))return socket.emit('auth:team_error','Authenticated team access required');
        if((event.startsWith('admin:') || ['badminton:start_lottery','badminton:reset_draft'].includes(event)) && socket.data.role!=='admin')return socket.emit('auth:team_error','Admin access required');
        if(['players:save','players:clear','schedule:save','schedule:reset'].includes(event) && socket.data.role!=='admin')return socket.emit('auth:team_error','Team or admin access required');
        next();
    });
    function roomList(){return Object.entries(LEAGUES).filter(([,league])=>league.room).map(([id,league])=>({id,name:league.room.name,sport:getLeagueSport(league),teams:league.teams.length,live:!!league.biddingActive || league.badmintonDraft?.phase === 'picking'}));}
    socket.on('rooms:list',()=>socket.emit('rooms:list',roomList()));
    socket.on('room:create',async ({name,password,viewerPassword,sport}={})=>{
        if(typeof name!=='string'||name.trim().length<3||name.trim().length>80)return socket.emit('auth:portal_error','Tournament name must be 3?80 characters');
        if(typeof password!=='string'||password.length<8||password.length>128)return socket.emit('auth:portal_error','Admin password must be 8-128 characters');
        if(viewerPassword == null || viewerPassword === '') viewerPassword = '1234';
        if(typeof viewerPassword!=='string'||!/^[0-9]{4}$/.test(viewerPassword))return socket.emit('auth:portal_error','Viewer password must be exactly 4 digits');
        const normalizedSport = normalizeSport(sport);
        const id='ROOM-'+crypto.randomBytes(4).toString('hex').toUpperCase();
        MANAGERS[id]=hashPassword(password);const league=createCleanLeague(normalizedSport);league.playersSnapshot={};
        league.room={name:name.trim(),sport:normalizedSport,viewerPassword:hashPassword(viewerPassword),createdAt:Date.now()};LEAGUES[id]=league;
        try {
            await immediateSaveToFirebase({ throwOnError: true, roomId: id });
        } catch (err) {
            delete LEAGUES[id];
            delete MANAGERS[id];
            DIRTY_ROOMS.delete(id);
            return socket.emit('auth:portal_error', 'Could not save the tournament room to the database. Please try again.');
        }
        for(const room of socket.rooms)if(room!==socket.id)socket.leave(room);
        socket.data={role:'admin',hostId:id,teamId:null};socket.join(`host:${id.toLowerCase()}`);socket.join(`admin:${id.toLowerCase()}`);
        socket.emit('manager:logged_in',{username:id,state:publicState(league,true)});io.emit('rooms:list',roomList());
    });
    socket.on('room:delete', async (data = {}, acknowledge) => {
        if (typeof acknowledge !== 'function') return;
        const hostId = socket.data.hostId;
        const league = LEAGUES[hostId];
        if (socket.data.role !== 'admin' || !league?.room) return acknowledge({ok:false,error:'Only this tournament admin can delete it.'});
        if (typeof data.password !== 'string' || data.password.length > 128 || !matchesPassword(data.password, MANAGERS[hostId])) return acknowledge({ok:false,error:'Incorrect admin password.'});
        if (data.name !== league.room.name) return acknowledge({ok:false,error:'The tournament name does not match.'});
        DELETING_ROOMS.add(hostId);
        const wasBidding = league.biddingActive;
        const timer = getHostTimer(hostId); const remaining = timer.time; const wasPaused = timer.paused;
        pauseHostTimer(hostId);
        const credential = MANAGERS[hostId];
        delete LEAGUES[hostId]; delete MANAGERS[hostId];
        try {
            await immediateSaveToFirebase({throwOnError:true, deleteRoomId: hostId});
        } catch (error) {
            LEAGUES[hostId] = league; MANAGERS[hostId] = credential; DELETING_ROOMS.delete(hostId);
            if (wasBidding && !wasPaused) startHostTimer(hostId, remaining);
            return acknowledge({ok:false,error:'Could not save the deletion. The tournament has been kept. Please try again.'});
        }
        for (const client of io.sockets.sockets.values()) {
            if (client.data.hostId !== hostId) continue;
            client.emit('room:deleted', {hostId,name:league.room.name});
            client.leave(`host:${hostId.toLowerCase()}`); client.leave(`admin:${hostId.toLowerCase()}`);
            client.data = {};
        }
        for (const key of Object.keys(TIMERS)) if (key.toLowerCase() === hostId.toLowerCase()) delete TIMERS[key];
        DELETING_ROOMS.delete(hostId);
        acknowledge({ok:true}); io.emit('rooms:list',roomList());
    });
    socket.on('room:viewer_password',async ({password}={})=>{
        if(socket.data.role!=='admin')return;
        if(password == null || password === '') password = '1234';
        if(typeof password!=='string'||!/^[0-9]{4}$/.test(password))return socket.emit('room:password_error','Viewer password must be exactly 4 digits');
        const league=getLeague(socket.data.hostId);if(!league.room)return;
        league.room.viewerPassword=hashPassword(password);await immediateSaveToFirebase();socket.emit('room:password_saved');
    });
    socket.on('manager:login', ({ username, password }) => {
        const rawUser = (username || '').toString().trim();
        const target = rawUser.toLowerCase();
        const foundManager = findManagerKey(rawUser);
        const effectiveUser = foundManager || rawUser;

        if ((foundManager && matchesPassword(password, MANAGERS[foundManager])) || 
            (target === 'admin' && (!MANAGERS['admin'] || MANAGERS['admin'] === password))) {
            for(const room of socket.rooms)if(room!==socket.id)socket.leave(room);
            socket.data.role = 'admin';
            socket.data.hostId = effectiveUser;
            socket.data.teamId = null;
            socket.join(`host:${effectiveUser.toLowerCase()}`);
            socket.join(`admin:${effectiveUser.toLowerCase()}`);
            const hostLeague = getLeague(effectiveUser);
            socket.emit('manager:logged_in', { username: effectiveUser, state: publicState(hostLeague, true) });
            if (hostLeague.currentActivePlayer) socket.emit('popup:open', {...hostLeague.currentActivePlayer, biddingActive:hostLeague.biddingActive});
            const timer = getHostTimer(effectiveUser);
            socket.emit('timer:sync', {paused:timer.paused,time:timer.time});
        } else {
            socket.emit('auth:portal_error', 'Invalid Credentials');
        }
    });

    socket.on('participant:connect', (hostId) => {
        const rawHost = (hostId || 'admin').toString().trim();
        const foundManager = findManagerKey(rawHost);
        const isRegistered = !!foundManager || rawHost.toLowerCase() === 'admin';
        if (!isRegistered) {
            return socket.emit('init:teams_available', { hostId: rawHost, teams: [], notFound: true });
        }

        const canonicalHost = foundManager || rawHost;
        // Team selection is public; do not join the live state channel yet.
        const hostLeague = getLeague(canonicalHost);
        const safeTeams = (hostLeague.teams || []).map(({ password, ...t }) => t);
        socket.emit('init:teams_available', { hostId: canonicalHost, teams: safeTeams, notFound: false });
    });

    socket.on('team:login', ({ teamId, password, role, hostId }) => {
        const effectiveHost = findManagerKey(hostId || '');
        if (!effectiveHost || !['team','listener'].includes(role)) return socket.emit('auth:team_error','Room or access role is invalid');
        const hostLeague=getLeague(effectiveHost);
        const team=(hostLeague.teams || []).find(t => t.id === teamId);
        if(role==='team' && (!team || !matchesPassword(password,team.password)))return socket.emit('auth:team_error','Incorrect team password');
        if(role==='listener' && (!hostLeague.room?.viewerPassword || !matchesPassword(password,hostLeague.room.viewerPassword)))return socket.emit('auth:team_error','Incorrect viewer password');
        for(const room of socket.rooms)if(room!==socket.id)socket.leave(room);
        socket.data={hostId:effectiveHost,role,teamId:role==='team'?team.id:null};
        socket.join(`host:${effectiveHost.toLowerCase()}`);
        socket.emit('auction:enter',{role,teamId:socket.data.teamId,hostId:effectiveHost,state:publicState(hostLeague)});
        if(hostLeague.currentActivePlayer)socket.emit('popup:open',{...hostLeague.currentActivePlayer,biddingActive:hostLeague.biddingActive});
        const timer = getHostTimer(effectiveHost);
        socket.emit('timer:sync',{paused:timer.paused,time:timer.time});
    });

    socket.on('admin:timer_control', (data) => {
        const hostId = socket.data.hostId || 'admin';
        const seconds = Number(data.time) || 30;
        const isPaused = !!data.paused;
        if (isPaused) {
            pauseHostTimer(hostId, seconds);
        } else {
            startHostTimer(hostId, seconds);
        }
    });
    
    function fisherYatesShuffle(array) {
        const arr = [...array];
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
    }

    // --- CODE SHUFFLE CONTROLS ---
    const shuffleCodes = (payload = {}) => {
        const opts = (typeof payload === 'string') ? { hostOverride: payload } : (payload && typeof payload === 'object' ? payload : {});
        const hostId = opts.hostOverride || socket.data.hostId || 'admin';
        const hostKey = hostId.toLowerCase();
        const league = getLeague(hostId);
        const requestedCat = (typeof opts.category === 'string' && opts.category.trim()) ? opts.category.trim().toUpperCase() : null;
        const mode = (opts.mode === 'category' || requestedCat) ? 'category' : 'global';

        if (mode === 'category') {
            if (!requestedCat) {
                socket.emit('admin:toast', { msg: '⚠️ Select a category first for Category-Wise Lottery.' });
                return;
            }
            if (!(league.categories || []).some(c => c.id === requestedCat)) {
                socket.emit('admin:toast', { msg: `⚠️ Category ${requestedCat} not found.` });
                return;
            }
        }

        const targetCategory = mode === 'category' ? requestedCat : null;
        let { pool } = buildShufflePool(league, targetCategory);
        if (!pool || pool.length === 0) {
            socket.emit('admin:toast', {
                msg: targetCategory
                    ? `⚠️ No unpurchased players available in ${targetCategory} to shuffle.`
                    : '⚠️ No players on the player list to shuffle code. Please add players first.'
            });
            return;
        }
        pool = fisherYatesShuffle(pool);
        league.lotteryQueue = pool;
        league.lotteryMode = mode;
        league.lotteryCategory = targetCategory;
        league.codeShuffleActive = true;
        league.unsoldRoundActive = false;
        league.pickedPlayerCode = pool[0] ? (pool[0].code || makePlayerCode(pool[0].category, pool[0].name, new Set())) : null;
        if (hostKey === 'admin') {
            STATE.lotteryQueue = league.lotteryQueue;
            STATE.lotteryMode = league.lotteryMode;
            STATE.lotteryCategory = league.lotteryCategory;
            STATE.codeShuffleActive = league.codeShuffleActive;
            STATE.unsoldRoundActive = league.unsoldRoundActive;
            STATE.pickedPlayerCode = league.pickedPlayerCode;
            io.to('host:admin').emit('state:updated', publicState(STATE));
            io.to('host:admin').emit('code_shuffle:started', { hasActivePlayer: !!STATE.currentActivePlayer, mode, category: targetCategory });
        }
        io.to(`host:${hostKey}`).emit('state:updated', publicState(league));
        io.to(`host:${hostKey}`).emit('code_shuffle:started', { hasActivePlayer: !!league.currentActivePlayer, mode, category: targetCategory });
        io.to(`host:${hostKey}`).emit('admin:toast', {
            msg: mode === 'category'
                ? `📂 Category-Wise Lottery ready for ${targetCategory} (${pool.length} player${pool.length === 1 ? '' : 's'})`
                : `🎲 Whole Database Lottery shuffled (${pool.length} player${pool.length === 1 ? '' : 's'} across all categories)`
        });
        immediateSaveToFirebase();
    };

    const shuffleUnsoldCodes = (payload = {}) => {
        const opts = (typeof payload === 'string') ? { hostOverride: payload } : (payload && typeof payload === 'object' ? payload : {});
        const hostId = opts.hostOverride || socket.data.hostId || 'admin';
        const hostKey = hostId.toLowerCase();
        const league = getLeague(hostId);
        const requestedCat = (typeof opts.category === 'string' && opts.category.trim()) ? opts.category.trim().toUpperCase() : null;
        const mode = (opts.mode === 'category' || requestedCat) ? 'category' : 'global';
        let { unsoldPool } = buildShufflePool(league, mode === 'category' ? requestedCat : null);
        if (!unsoldPool.length) {
            const cats = (mode === 'category' && requestedCat)
                ? (league.categories || []).filter(c => c.id === requestedCat)
                : (league.categories || []);
            cats.forEach(cat => {
                const players = (league.playersSnapshot && league.playersSnapshot[cat.id]) || [];
                players.forEach(p => {
                    const key = `${cat.id}:${p.name}`;
                    let isSold = false;
                    (league.teams || []).forEach(t => { if (teamHasPurchasedPlayer(t, cat.id, p.name)) isSold = true; });
                    if (!isSold && league.unsoldPlayers?.[key] && !unsoldPool.some(u => u.category === cat.id && u.name === p.name)) {
                        const usedCodes = new Set(unsoldPool.map(u => u.code));
                        unsoldPool.push({
                            category: cat.id,
                            name: p.name,
                            base: cat.base,
                            image: p.image,
                            jerseyNumber: sanitizeJerseyNumber(p.jerseyNumber),
                            positions: normalizePlayerPositions(p.positions || p.position),
                            code: makePlayerCode(cat.id, p.name, usedCodes),
                            isUnsold: true
                        });
                    }
                });
            });
        }
        if (!unsoldPool || unsoldPool.length === 0) {
            socket.emit('admin:toast', { msg: '⚠️ No unsold players on the player list to shuffle.' });
            return;
        }
        unsoldPool = fisherYatesShuffle(unsoldPool);
        league.lotteryQueue = unsoldPool;
        league.lotteryMode = mode;
        league.lotteryCategory = mode === 'category' ? requestedCat : null;
        league.codeShuffleActive = true;
        league.unsoldRoundActive = true;
        league.pickedPlayerCode = unsoldPool[0] ? (unsoldPool[0].code || makePlayerCode(unsoldPool[0].category, unsoldPool[0].name, new Set())) : null;
        if (hostKey === 'admin') {
            STATE.lotteryQueue = league.lotteryQueue;
            STATE.lotteryMode = league.lotteryMode;
            STATE.lotteryCategory = league.lotteryCategory;
            STATE.codeShuffleActive = league.codeShuffleActive;
            STATE.unsoldRoundActive = league.unsoldRoundActive;
            STATE.pickedPlayerCode = league.pickedPlayerCode;
            io.to('host:admin').emit('state:updated', publicState(STATE));
            io.to('host:admin').emit('code_shuffle:started', { hasActivePlayer: !!STATE.currentActivePlayer, isUnsoldRound: true, mode, category: league.lotteryCategory });
        }
        io.to(`host:${hostKey}`).emit('state:updated', publicState(league));
        io.to(`host:${hostKey}`).emit('code_shuffle:started', { hasActivePlayer: !!league.currentActivePlayer, isUnsoldRound: true, mode, category: league.lotteryCategory });
        immediateSaveToFirebase();
    };

    socket.on('admin:shuffle_codes', shuffleCodes);
    socket.on('admin:generate_lottery', shuffleCodes);
    socket.on('admin:shuffle_unsold', shuffleUnsoldCodes);
    socket.on('admin:pick_code', () => {
        if (socket.data.role !== 'admin') return;
        const hostId = socket.data.hostId || 'admin';
        const hostKey = hostId.toLowerCase();
        const league = getLeague(hostId);
        
        // Find next player in queue that is not already purchased
        const queue = league.lotteryQueue || [];
        const next = queue.find(p => !(league.teams || []).some(t => teamHasPurchasedPlayer(t, p.category, p.name)));
        
        if (!next) {
            // Check if there are unqueued available players in snapshot pool
            const { pool, unsoldPool } = buildShufflePool(league);
            const totalAvailable = [...pool, ...unsoldPool];
            if (totalAvailable.length === 0) {
                socket.emit('admin:toast', { msg: '⚠️ No players on the player list to pick a code. Please add players first.' });
                return;
            }
            league.lotteryQueue = totalAvailable;
            const chosen = totalAvailable[0];
            league.pickedPlayerCode = chosen.code || makePlayerCode(chosen.category, chosen.name, new Set());
        } else {
            league.pickedPlayerCode = next.code || makePlayerCode(next.category, next.name, new Set());
        }

        if (hostKey === 'admin') STATE.pickedPlayerCode = league.pickedPlayerCode;
        io.to(`host:${hostKey}`).emit('state:updated', publicState(league));
        if (hostKey === 'admin') io.to('host:admin').emit('state:updated', publicState(STATE));
        immediateSaveToFirebase();
    });
    socket.on('admin:reset_codes', () => {
        const hostId = socket.data.hostId || 'admin';
        const hostKey = hostId.toLowerCase();
        const league = getLeague(hostId);
        league.currentActivePlayer = null;
        league.pickedPlayerCode = null;
        league.lotteryQueue = [];
        league.lotteryMode = 'global';
        league.lotteryCategory = null;
        league.codeShuffleActive = false;
        league.unsoldRoundActive = false;
        league.biddingActive = false;
        const timer = getHostTimer(hostId);
        timer.paused = false;
        timer.time = 30;
        if (timer.interval) {
            clearInterval(timer.interval);
            timer.interval = null;
        }
        if (hostKey === 'admin') {
            STATE.currentActivePlayer = null;
            STATE.pickedPlayerCode = null;
            STATE.lotteryQueue = [];
            STATE.lotteryMode = 'global';
            STATE.lotteryCategory = null;
            STATE.codeShuffleActive = false;
            STATE.unsoldRoundActive = false;
            STATE.biddingActive = false;
            TIMER_STATE = { paused: false, time: 30 };
            if (serverTimerInterval) {
                clearInterval(serverTimerInterval);
                serverTimerInterval = null;
            }
            io.to('host:admin').emit('popup:close');
            io.to('host:admin').emit('state:updated', publicState(STATE));
            io.to('host:admin').emit('admin:toast', { msg: '🔄 Code Shuffle & Unsold Round Deactivated' });
        }
        io.to(`host:${hostKey}`).emit('popup:close');
        io.to(`host:${hostKey}`).emit('state:updated', publicState(league));
        io.to(`host:${hostKey}`).emit('admin:toast', { msg: '🔄 Code Shuffle & Unsold Round Deactivated' });
        immediateSaveToFirebase();
    });

    socket.on('admin:start_bidding', () => {
        const hostId = socket.data.hostId || 'admin';
        startHostTimer(hostId, 30);
        immediateSaveToFirebase();
    });
    
    socket.on('admin:mark_unsold', ({ category, name }) => {
        const hostId = socket.data.hostId || 'admin';
        markPlayerUnsoldInternal(category, name, hostId);
    });

    socket.on('admin:save_team_rtm', async ({ teamId, selectedPlayers }) => {
        if (!teamId || !Array.isArray(selectedPlayers)) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        if (!targetLeague.previousOwners) targetLeague.previousOwners = {};

        // Remove previous RTM tags assigned to this team
        Object.keys(targetLeague.previousOwners).forEach(key => {
            if (targetLeague.previousOwners[key] === teamId) delete targetLeague.previousOwners[key];
        });

        // Add the selected RTM tags
        selectedPlayers.forEach(p => {
            if (p.catId && p.name) {
                targetLeague.previousOwners[`${p.catId}:${p.name}`] = teamId;
            }
        });

        if (hostId.toLowerCase() === 'admin') {
            STATE.previousOwners = targetLeague.previousOwners;
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `RTM tags updated & saved` });
        await immediateSaveToFirebase();
    });

    socket.on('admin:set_previous_owners', async ({ previousOwners }) => {
        if (typeof previousOwners === 'object' && previousOwners !== null) {
            const hostId = socket.data.hostId || 'admin';
            const targetLeague = getLeague(hostId);
            targetLeague.previousOwners = previousOwners;
            if (hostId.toLowerCase() === 'admin') {
                STATE.previousOwners = previousOwners;
            }
            broadcastLeagueUpdate(hostId, targetLeague);
            await immediateSaveToFirebase();
        }
    });

    socket.on('admin:remove_previous', async ({ teamId, players, previousOwners }) => {
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        if (previousOwners && typeof previousOwners === 'object') {
            targetLeague.previousOwners = previousOwners;
        } else if (teamId && Array.isArray(players)) {
            if (!targetLeague.previousOwners) targetLeague.previousOwners = {};
            players.forEach(p => {
                const key = `${p.catId}:${p.name}`;
                if (targetLeague.previousOwners[key] === teamId) delete targetLeague.previousOwners[key];
            });
        }
        if (hostId.toLowerCase() === 'admin') {
            STATE.previousOwners = targetLeague.previousOwners;
        }
        broadcastLeagueUpdate(hostId, targetLeague);
        await immediateSaveToFirebase();
    });

    socket.on('admin:import_previous', async ({ teamId, players }) => {
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        if (!targetLeague.previousOwners) targetLeague.previousOwners = {};
        let added = 0, skipped = 0;
        players.forEach(p => {
            const key = `${p.catId}:${p.name}`;
            const currentOwner = targetLeague.previousOwners[key];
            if (currentOwner && currentOwner !== teamId) {
                skipped++;
                return;
            }
            targetLeague.previousOwners[key] = teamId;
            added++;
        });
        if (hostId.toLowerCase() === 'admin') {
            STATE.previousOwners = targetLeague.previousOwners;
        }
        broadcastLeagueUpdate(hostId, targetLeague);
        if (skipped) io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `Skipped ${skipped} player(s) already tagged to another team` });
        if (added) io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `Tagged ${added} player(s)` });
        await immediateSaveToFirebase();
    });

    socket.on('rtm:lockImpact', ({ category, name, rtmTeamId }) => {
        if (socket.data.role !== 'admin' && String(socket.data.teamId || '').toUpperCase() !== String(rtmTeamId || '').toUpperCase()) {
            return;
        }
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const team = (targetLeague.teams || []).find(t => t.id === rtmTeamId);
        const key = `${category}:${name}`;
        if (!team || team.rtmUsed || (getLeagueSport(targetLeague) === 'cricket' && getTeamCategoryPurchases(team, category).length > 0) || !targetLeague.previousOwners || targetLeague.previousOwners[key] !== rtmTeamId) return;
        if (!targetLeague.rtmImpactLocks) targetLeague.rtmImpactLocks = {};
        if (!targetLeague.rtmImpactLocks[key]) targetLeague.rtmImpactLocks[key] = {};
        targetLeague.rtmImpactLocks[key][rtmTeamId] = true;
        if (hostId.toLowerCase() === 'admin') {
            STATE.rtmImpactLocks = targetLeague.rtmImpactLocks;
        }
        pauseServerTimer(hostId);
        broadcastLeagueUpdate(hostId, targetLeague);
        debouncedSaveToFirebase();
    });

    socket.on('team:activateImpact', async ({ teamId, category, playerName }) => {
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        if (socket.data.role === 'team' && String(socket.data.teamId || '').toUpperCase() !== String(teamId || '').toUpperCase()) {
            socket.emit('admin:toast', { msg: '❌ Not authorized for this franchise', type: 'impact' });
            return;
        }
        const effectiveTeamId = socket.data.role === 'team' ? socket.data.teamId : teamId;
        const team = (targetLeague.teams || []).find(t => t.id === effectiveTeamId);
        const bonus = Number((targetLeague.config && targetLeague.config.impactAmount) || 0);
        if (!(bonus > 0)) {
            socket.emit('admin:toast', { msg: '⚠️ Impact bonus is not enabled for this tournament', type: 'impact' });
            return;
        }
        if (isRTMImpactLocked(effectiveTeamId, category, playerName, targetLeague)) {
            io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `⚡ Impact locked: ${team ? team.name : effectiveTeamId} has RTM available for ${playerName}`, type: 'rtm' });
            return;
        }
        if (team && !team.impactUsed && !team.impactActive && bonus > 0) {
            team.purse = Number(team.purse) + bonus;
            team.impactActive = true;
            team.impactUsed = true; 
            team.impactTarget = `${category}:${playerName}`; 
            if (hostId.toLowerCase() === 'admin') {
                const adminTeam = (STATE.teams || []).find(t => t.id === effectiveTeamId);
                if (adminTeam) {
                    adminTeam.purse = team.purse;
                    adminTeam.impactActive = true;
                    adminTeam.impactUsed = true;
                    adminTeam.impactTarget = team.impactTarget;
                }
            }
            io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `⚡ IMPACT: ${team.name} on ${playerName}`, type: 'impact' });
            broadcastLeagueUpdate(hostId, targetLeague);
            await immediateSaveToFirebase();
        }
    });

    socket.on('admin:resetImpact', async ({ teamId }) => {
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const team = (targetLeague.teams || []).find(t => t.id === teamId);
        const bonus = Number((targetLeague.config && targetLeague.config.impactAmount) || STATE.config.impactAmount) || 0;
        if (team) {
            if (team.impactActive) team.purse = Math.max(0, Number(team.purse) - bonus); 
            team.impactUsed = false;
            team.impactActive = false;
            team.impactTarget = null;
            if (hostId.toLowerCase() === 'admin') {
                const adminTeam = (STATE.teams || []).find(t => t.id === teamId);
                if (adminTeam) {
                    adminTeam.purse = team.purse;
                    adminTeam.impactUsed = false;
                    adminTeam.impactActive = false;
                    adminTeam.impactTarget = null;
                }
            }
            io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `↩️ Impact Reset for ${team.name}`, type: 'normal' });
            broadcastLeagueUpdate(hostId, targetLeague);
            await immediateSaveToFirebase();
        }
    });

    function getTeamSpentAmount(league, team, filterCatId = null) {
        if (!league || !team) return 0;
        let total = 0;
        getAllTeamPurchases(team).forEach(({ cat, name }) => {
            if (filterCatId && cat !== filterCatId) return;
            const key = `${cat}:${name}`;
            const catObj = (league.categories || []).find(c => c.id === cat);
            const fallbackBase = Math.max(0, Number(catObj?.base) || 0);
            const hasSold = league.soldPrices && league.soldPrices[key] !== undefined && league.soldPrices[key] !== null;
            total += hasSold ? (Number(league.soldPrices[key]) || 0) : fallbackBase;
        });
        return total;
    }

    function clearKeysForCategoryOrPlayer(league, catId, playerName = null) {
        if (!league || !catId) return;
        const prefix = `${catId}:`;
        const maps = ['soldPrices', 'directSigns', 'rtmEvents', 'unsoldPlayers', 'activeBids', 'activeBidders', 'rtmImpactLocks'];
        maps.forEach(m => {
            const obj = league[m];
            if (!obj || typeof obj !== 'object') return;
            if (playerName) {
                delete obj[`${catId}:${playerName}`];
            } else {
                Object.keys(obj).forEach(k => {
                    if (k.startsWith(prefix)) delete obj[k];
                });
            }
        });
    }

    socket.on('admin:resetTeam', async ({ teamId }) => {
        if (socket.data.role !== 'admin') {
            socket.emit('admin:toast', { msg: '❌ Only admin can reset a team', type: 'normal' });
            return;
        }
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const team = (targetLeague.teams || []).find(t => t.id === teamId);
        if (team) {
            const spent = getTeamSpentAmount(targetLeague, team);
            const restoredPurse = (Number.isFinite(Number(team.initialPurse)) && Number(team.initialPurse) >= 0)
                ? Number(team.initialPurse)
                : ((Number(team.purse) || 0) + spent);
            team.purse = restoredPurse;
            team.initialPurse = restoredPurse;
            getAllTeamPurchases(team).forEach(({ cat, name }) => {
                clearKeysForCategoryOrPlayer(targetLeague, cat, name);
            });
            team.purchases = {};
            team.impactUsed = false;
            team.impactActive = false;
            team.impactTarget = null;
            team.directSignUsed = false;
            team.rtmUsed = false;
            if (targetLeague.badmintonDraft && Array.isArray(targetLeague.badmintonDraft.picks)) {
                targetLeague.badmintonDraft.picks = targetLeague.badmintonDraft.picks.filter(p => p.teamId !== teamId);
            }

            if (hostId.toLowerCase() === 'admin' && targetLeague !== STATE) {
                STATE.teams = targetLeague.teams;
                STATE.soldPrices = targetLeague.soldPrices;
                STATE.directSigns = targetLeague.directSigns;
                STATE.rtmEvents = targetLeague.rtmEvents;
                STATE.unsoldPlayers = targetLeague.unsoldPlayers;
                STATE.activeBids = targetLeague.activeBids;
                STATE.activeBidders = targetLeague.activeBidders;
                STATE.rtmImpactLocks = targetLeague.rtmImpactLocks;
                STATE.badmintonDraft = targetLeague.badmintonDraft;
            }

            io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `Team ${team.name} Reset (Purse: ৳${restoredPurse})`, type: 'normal' });
            broadcastLeagueUpdate(hostId, targetLeague);
            await immediateSaveToFirebase();
        }
    });

    socket.on('admin:resetAcquiredPlayers', async () => {
        if (socket.data.role !== 'admin') {
            socket.emit('admin:toast', { msg: '❌ Only admin can reset acquired players', type: 'normal' });
            return;
        }
        const hostId = socket.data.hostId || 'admin';
        const hostKey = hostId.toLowerCase();
        const targetLeague = getLeague(hostId);

        let clearedCount = 0;
        (targetLeague.teams || []).forEach(t => {
            const acquired = getAllTeamPurchases(t);
            clearedCount += acquired.length;
            const spent = getTeamSpentAmount(targetLeague, t);
            const restoredPurse = (Number.isFinite(Number(t.initialPurse)) && Number(t.initialPurse) >= 0)
                ? Number(t.initialPurse)
                : ((Number(t.purse) || 0) + spent);
            t.purse = restoredPurse;
            t.initialPurse = restoredPurse;
            t.purchases = {};
            t.impactUsed = false;
            t.impactActive = false;
            t.impactTarget = null;
            t.directSignUsed = false;
            t.rtmUsed = false;
        });

        targetLeague.soldPrices = {};
        targetLeague.directSigns = {};
        targetLeague.rtmEvents = {};
        targetLeague.unsoldPlayers = {};
        targetLeague.activeBids = {};
        targetLeague.activeBidders = {};
        targetLeague.rtmImpactLocks = {};
        targetLeague.rtmState = null;
        targetLeague.currentActivePlayer = null;
        targetLeague.pickedPlayerCode = null;
        targetLeague.biddingActive = false;
        targetLeague.codeShuffleActive = false;
        targetLeague.unsoldRoundActive = false;
        targetLeague.lotteryQueue = [];
        if (getLeagueSport(targetLeague) === 'badminton') {
            targetLeague.badmintonDraft = getDefaultBadmintonDraft();
        }

        const timer = getHostTimer(hostId);
        timer.paused = false;
        timer.time = 30;
        if (timer.interval) {
            clearInterval(timer.interval);
            timer.interval = null;
        }

        if (hostKey === 'admin' && targetLeague !== STATE) {
            STATE.teams = targetLeague.teams;
            STATE.soldPrices = targetLeague.soldPrices;
            STATE.directSigns = targetLeague.directSigns;
            STATE.rtmEvents = targetLeague.rtmEvents;
            STATE.unsoldPlayers = targetLeague.unsoldPlayers;
            STATE.activeBids = targetLeague.activeBids;
            STATE.activeBidders = targetLeague.activeBidders;
            STATE.rtmImpactLocks = targetLeague.rtmImpactLocks;
            STATE.rtmState = null;
            STATE.currentActivePlayer = null;
            STATE.pickedPlayerCode = null;
            STATE.biddingActive = false;
            STATE.codeShuffleActive = false;
            STATE.unsoldRoundActive = false;
            STATE.lotteryQueue = [];
            STATE.badmintonDraft = targetLeague.badmintonDraft;
            TIMER_STATE = { paused: false, time: 30 };
            if (serverTimerInterval) {
                clearInterval(serverTimerInterval);
                serverTimerInterval = null;
            }
        }

        io.to(`host:${hostKey}`).emit('popup:close');
        io.to(`host:${hostKey}`).emit('rtm:cleared');
        if (hostKey === 'admin') {
            io.to('host:admin').emit('popup:close');
            io.to('host:admin').emit('rtm:cleared');
        }
        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostKey}`).emit('admin:toast', {
            msg: clearedCount > 0
                ? `↩️ Reset ${clearedCount} acquired player${clearedCount === 1 ? '' : 's'} — all players available & purses restored`
                : '↩️ All bids and active sale flags cleared',
            type: 'normal'
        });
        await immediateSaveToFirebase();
    });

    socket.on('admin:resetPlayer', async ({ category, name }) => {
        if (socket.data.role !== 'admin') {
            socket.emit('admin:toast', { msg: '❌ Only admin can reset a player', type: 'normal' });
            return;
        }

        const hostId = socket.data.hostId || 'admin';
        const hostKey = hostId.toLowerCase();
        const targetLeague = getLeague(hostId);
        const key = `${category}:${name}`;
        const cat = (targetLeague.categories || STATE.categories || []).find(c => c.id === category);
        const basePrice = Number(cat?.base) || 0;
        const hasSold = targetLeague.soldPrices && targetLeague.soldPrices[key] !== undefined && targetLeague.soldPrices[key] !== null;
        const hasActiveBid = targetLeague.activeBids && targetLeague.activeBids[key] !== undefined && targetLeague.activeBids[key] !== null;
        const soldPrice = hasSold
            ? (Number(targetLeague.soldPrices[key]) || 0)
            : (hasActiveBid ? (Number(targetLeague.activeBids[key]) || 0) : basePrice);
        const matchingBuyers = (targetLeague.teams || []).filter(t => teamHasPurchasedPlayer(t, category, name));
        const primaryBuyer = matchingBuyers[0] || null;
        const wasDirect = !!(targetLeague.directSigns && targetLeague.directSigns[key]);
        const wasRTM = !!(targetLeague.rtmEvents && targetLeague.rtmEvents[key]);
        const impactBonus = Number((targetLeague.config && targetLeague.config.impactAmount) || STATE.config.impactAmount) || 0;

        matchingBuyers.forEach((buyer, idx) => {
            if (idx === 0) buyer.purse = (Number(buyer.purse) || 0) + soldPrice;
            removeTeamPurchase(buyer, category, name);
            if (wasDirect) buyer.directSignUsed = false;
            if (wasRTM) buyer.rtmUsed = false;
        });

        (targetLeague.teams || []).forEach(t => {
            if (t.impactTarget === key) {
                if (t.impactActive || (primaryBuyer && t.id === primaryBuyer.id)) t.purse = Math.max(0, (Number(t.purse) || 0) - impactBonus);
                t.impactUsed = false;
                t.impactActive = false;
                t.impactTarget = null;
            }
        });

        if (targetLeague.badmintonDraft && Array.isArray(targetLeague.badmintonDraft.picks)) {
            targetLeague.badmintonDraft.picks = targetLeague.badmintonDraft.picks.filter(p => !(p.category === category && p.name === name));
        }

        clearKeysForCategoryOrPlayer(targetLeague, category, name);
        if (targetLeague.rtmState && targetLeague.rtmState.category === category && targetLeague.rtmState.name === name) {
            targetLeague.rtmState = null;
            io.to(`host:${hostKey}`).emit('rtm:cleared');
        }
        if (targetLeague.currentActivePlayer && targetLeague.currentActivePlayer.category === category && targetLeague.currentActivePlayer.name === name) {
            targetLeague.currentActivePlayer = null;
            targetLeague.biddingActive = false;
            const timer = getHostTimer(hostId);
            timer.paused = false;
            timer.time = 30;
            if (timer.interval) {
                clearInterval(timer.interval);
                timer.interval = null;
            }
            io.to(`host:${hostKey}`).emit('popup:close');
        }

        if (hostKey === 'admin' && targetLeague !== STATE) {
            STATE.teams = targetLeague.teams;
            STATE.soldPrices = targetLeague.soldPrices;
            STATE.directSigns = targetLeague.directSigns;
            STATE.rtmEvents = targetLeague.rtmEvents;
            STATE.unsoldPlayers = targetLeague.unsoldPlayers;
            STATE.rtmImpactLocks = targetLeague.rtmImpactLocks;
            STATE.activeBids = targetLeague.activeBids;
            STATE.activeBidders = targetLeague.activeBidders;
            STATE.rtmState = targetLeague.rtmState;
            STATE.currentActivePlayer = targetLeague.currentActivePlayer;
            STATE.biddingActive = targetLeague.biddingActive;
            STATE.badmintonDraft = targetLeague.badmintonDraft;
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostKey}`).emit('admin:toast', { msg: `↩️ ${name} reset to base ৳${basePrice}${primaryBuyer ? ` and ৳${soldPrice} refunded to ${primaryBuyer.name}` : ''}`, type: 'normal' });
        await immediateSaveToFirebase();
    });

    socket.on('admin:select_player', (playerData) => {
        if (!playerData || typeof playerData.category !== 'string' || typeof playerData.name !== 'string') return;
        const hostId=socket.data.hostId;const league=getLeague(hostId);
        const category=league.categories.find(c=>c.id===playerData.category);
        const player=(league.playersSnapshot[playerData.category]||[]).find(p=>p.name===playerData.name);
        if(!category||!player)return;
        const selectedPlayer={
            ...playerData,
            image: player.image || playerData.image || '',
            jerseyNumber: sanitizeJerseyNumber(player.jerseyNumber ?? playerData.jerseyNumber),
            positions: normalizePlayerPositions(player.positions || player.position),
            base:category.base,
            currentPrice:league.activeBids[`${category.id}:${player.name}`]||category.base,
            revealStartedAt:playerData.revealCode?Date.now()+PLAYER_REVEAL_DELAY_MS:null
        };
        league.currentActivePlayer=selectedPlayer;league.biddingActive=false;
        pauseHostTimer(hostId,30);broadcastLeagueUpdate(hostId,league);
        io.to(`host:${hostId.toLowerCase()}`).emit('popup:open',selectedPlayer);
        immediateSaveToFirebase();
    });

    socket.on('admin:adjust_bid', ({ category, name, price, delta } = {}) => {
        const hostId = socket.data.hostId;
        const league = getLeague(hostId);
        const player = league.currentActivePlayer;
        const cat = (league.categories || []).find(c => c.id === category);
        if (!cat || !player || player.category !== category || player.name !== name) return;
        if (!league.activeBids) league.activeBids = {};
        if (!league.activeBidders) league.activeBidders = {};
        const key = `${category}:${name}`;
        const previousPrice = Number(league.activeBids[key] ?? player.currentPrice ?? cat.base) || 0;
        const newPrice = typeof delta === 'number' && Number.isFinite(delta) ? previousPrice + delta : Number(price);
        if (!Number.isFinite(newPrice) || newPrice === previousPrice) return;
        if (newPrice < Number(cat.base)) {
            socket.emit('admin:toast', { msg: `Cannot decrease bid below base price (৳${cat.base})` });
            return;
        }
        const action = newPrice > previousPrice ? 'increased' : 'decreased';
        const currentBidder = league.activeBidders[key] || null;
        const team = (league.teams || []).find(t => t.id === currentBidder);
        const bidText = `Admin ${action} the bid to \u09f3${newPrice}`;
        const bid = { category, name, price:newPrice, previousPrice, highBidderId:currentBidder, teamId:currentBidder, teamName:team?.name || 'Admin', isAdjustment:true, actor:'admin', action, bidText, adjustmentText:bidText };
        league.activeBids[key] = newPrice;
        player.currentPrice = newPrice; player.adminAdjusted = true; player.lastBidEvent = bid;
        if (hostId && hostId.toLowerCase() === 'admin' && league !== STATE) {
            if (!STATE.activeBids) STATE.activeBids = {};
            STATE.activeBids[key] = newPrice;
            if (STATE.currentActivePlayer && STATE.currentActivePlayer.category === category && STATE.currentActivePlayer.name === name) {
                STATE.currentActivePlayer.currentPrice = newPrice;
                STATE.currentActivePlayer.adminAdjusted = true;
                STATE.currentActivePlayer.lastBidEvent = bid;
            }
        }
        if (league.biddingActive && !getHostTimer(hostId).paused) startHostTimer(hostId, 30);
        io.to(`host:${hostId.toLowerCase()}`).emit('player:bid', bid);
        immediateSaveToFirebase();
    });

    socket.on('admin:start_timer', () => {
        if (socket.data.role !== 'admin') return;
        const hostId = socket.data.hostId || 'admin';
        startHostTimer(hostId);
    });

    socket.on('admin:close_popup', () => { 
        const hostId = socket.data.hostId || 'admin';
        const hostKey = hostId.toString().toLowerCase();
        const league = getLeague(hostId);
        league.currentActivePlayer = null; 
        league.biddingActive = false;
        const timer = getHostTimer(hostId);
        timer.paused = false;
        timer.time = 30;
        if (timer.interval) {
            clearInterval(timer.interval);
            timer.interval = null;
        }
        if (hostKey === 'admin') {
            STATE.currentActivePlayer = null; 
            STATE.biddingActive = false;
            TIMER_STATE = { paused: false, time: 30 }; 
            if (serverTimerInterval) {
                clearInterval(serverTimerInterval);
                serverTimerInterval = null;
            }
            io.to('host:admin').emit('popup:close');
        }
        io.to(`host:${hostKey}`).emit('popup:close');
        immediateSaveToFirebase(); 
    });

    socket.on('player:bid', (data) => {
        if (!data) return;
        const hostId = socket.data.hostId || 'admin';
        const hostKey = hostId.toString().toLowerCase();
        const league = getLeague(hostId);

        if (socket.data.role !== 'admin' && socket.data.role !== 'team') {
            socket.emit('admin:toast', { msg: '❌ Sign in as a franchise before placing a bid' });
            return;
        }
        if (socket.data.role === 'team' && String(socket.data.teamId || '').toUpperCase() !== String(data.teamId || '').toUpperCase()) {
            socket.emit('admin:toast', { msg: '❌ Not authorized for this franchise' });
            return;
        }
        const validPrice = Number(data.price);
        if (!Number.isFinite(validPrice) || validPrice <= 0) return;
        const category = league.categories.find(c => c.id === data.category);
        if (!category || !league.currentActivePlayer || league.currentActivePlayer.category !== data.category || league.currentActivePlayer.name !== data.name) return;
        if (validPrice < Number(category.base)) return;

        const key = `${data.category}:${data.name}`;
        const team = data.teamId ? (league.teams || []).find(t => t.id === data.teamId) : null;
        const timer = getHostTimer(hostId);

        // Team bid validation
        if (data.teamId) {
            if (!league.biddingActive) {
                socket.emit('admin:toast', { msg: '⚠️ Bidding has not started yet' });
                return;
            }
            if (timer.paused) {
                socket.emit('admin:toast', { msg: '⏸️ Bidding is currently paused' });
                return;
            }
            if (!team) {
                socket.emit('admin:toast', { msg: '❌ Franchise not found' });
                return;
            }
            if (league.activeBidders && league.activeBidders[key] === data.teamId && socket.data.role !== 'admin') {
                socket.emit('admin:toast', { msg: '✋ You are already the highest bidder for this player' });
                return;
            }
            if (Number(team.purse) < validPrice) {
                socket.emit('admin:toast', { msg: `❌ Insufficient purse balance (Purse: ৳${team.purse})` });
                return;
            }
            const sport = getLeagueSport(league);
            if (sport === 'cricket' && getTeamCategoryPurchases(team, data.category).length > 0) {
                socket.emit('admin:toast', { msg: `❌ You already have a player from ${data.category}` });
                return;
            }
            let activeFootballPos = null;
            if (sport === 'football') {
                const playerObj = (league.playersSnapshot?.[data.category] || []).find(p => p.name === data.name);
                activeFootballPos = playerObj?.positions || playerObj?.position;
                const posCheck = canTeamAddFootballPlayer(team, activeFootballPos, league);
                if (!posCheck.ok) {
                    socket.emit('admin:toast', { msg: `❌ ${posCheck.msg}` });
                    return;
                }
                const reservedTeam = getFootballCategoryAutoReserveTarget(league, data.category, data.name, activeFootballPos);
                if (reservedTeam && reservedTeam.id !== team.id) {
                    socket.emit('admin:toast', { msg: `❌ Reserved for ${reservedTeam.name} (remaining team without a player in ${category.name})` });
                    return;
                }
            }
            const reserve = getSaleReserve(team, data.category, league, data.name, activeFootballPos);
            if ((Number(team.purse) - validPrice) < reserve) {
                socket.emit('admin:toast', { msg: `❌ Must reserve ৳${reserve} for remaining required slots!` });
                return;
            }
        }

        const currentTopBid = Number(league.activeBids && league.activeBids[key]) || 0;
        const currentTopBidder = league.activeBidders ? league.activeBidders[key] : null;
        if (data.teamId) {
            const step = Number(category.increment);
            const minimum = Object.prototype.hasOwnProperty.call(league.activeBids, key) ? currentTopBid + step : Number(category.base);
            const steps = (validPrice - Number(category.base)) / step;
            if (!(step > 0) || validPrice < minimum || Math.abs(steps - Math.round(steps)) > 0.000001) {
                return socket.emit('admin:toast', {msg:'Bid must follow the category increment and exceed the current bid.'});
            }
        }


        if (currentTopBidder && currentTopBidder !== 'ADMIN' && validPrice <= currentTopBid && data.teamId && data.teamId !== 'ADMIN') {
            socket.emit('admin:toast', { msg: `⚠️ Bid must be higher than current bid (৳${currentTopBid})` });
            return;
        }

        if (!league.activeBids) league.activeBids = {};
        if (!league.activeBidders) league.activeBidders = {};

        league.activeBids[key] = validPrice;
        league.activeBidders[key] = data.teamId ? data.teamId : 'ADMIN';

        if (league.currentActivePlayer && league.currentActivePlayer.name === data.name) {
            league.currentActivePlayer.currentPrice = validPrice;
            if (data.teamId && data.teamId !== 'ADMIN') {
                league.currentActivePlayer.adminAdjusted = false;
            }
        }

        // Reset timer back to 30s on every valid bid
        if (league.biddingActive) {
            startHostTimer(hostId, 30);
        }

        const bidPayload = { category:data.category, name:data.name, teamId:data.teamId || null, price:validPrice, highBidderId:league.activeBidders[key], teamName:team ? team.name : 'Admin', isAdjustment:false, actor:team ? 'team' : 'admin', action:'bid', bidText:`${team ? team.name : 'Admin'} bid \u09f3${validPrice}` };
        league.currentActivePlayer.lastBidEvent = bidPayload;
        io.to(`host:${hostKey}`).emit('player:bid', bidPayload);

        if (hostKey === 'admin') {
            if (!STATE.activeBids) STATE.activeBids = {};
            if (!STATE.activeBidders) STATE.activeBidders = {};
            STATE.activeBids[key] = validPrice;
            STATE.activeBidders[key] = league.activeBidders[key];
            if (STATE.currentActivePlayer && STATE.currentActivePlayer.name === data.name) {
                STATE.currentActivePlayer.currentPrice = validPrice;
                if (data.teamId && data.teamId !== 'ADMIN') {
                    STATE.currentActivePlayer.adminAdjusted = false;
                }
            }
        }
        
        // AUTO-SELL CHECK:
        // - Cricket (1-per-category): last player in category OR last team without a player in category.
        // - Football (category parity): when 1 player and 1 eligible unfulfilled team remain in that category.
        const currentSport = getLeagueSport(league);
        if ((currentSport === 'cricket' || currentSport === 'football') && data.teamId && team && getTeamCategoryPurchases(team, data.category).length === 0) {
            const categoryId = data.category;
            const categoryPlayers = (league.playersSnapshot?.[categoryId] || []);
            const soldInCat = new Set();
            (league.teams || []).forEach(t => {
                getTeamCategoryPurchases(t, categoryId).forEach(n => soldInCat.add(n));
            });
            const unacquiredCount = categoryPlayers.filter(p => p && p.name && !soldInCat.has(p.name)).length;
            const unfulfilledTeamsForCat = (league.teams || []).filter(t => getTeamCategoryPurchases(t, categoryId).length === 0);

            const isLastPlayerInCategory = unacquiredCount <= 1;
            const isSingleUnfulfilledTeam = unfulfilledTeamsForCat.length <= 1;
            const shouldAutoSell = currentSport === 'cricket'
                ? (isLastPlayerInCategory || isSingleUnfulfilledTeam)
                : (isLastPlayerInCategory && unfulfilledTeamsForCat.length === 1);

            if (shouldAutoSell) {
                const soldSuccess = executeSale({
                    category: data.category,
                    name: data.name,
                    price: validPrice,
                    teamId: data.teamId,
                    isDirect: false,
                    isRTM: false
                }, hostId);
                if (soldSuccess) {
                    const toastMsg = `⚡ AUTO-SOLD: ${data.name} to ${team.name} @ ৳${validPrice}!`;
                    io.to(`host:${hostKey}`).emit('admin:toast', { msg: toastMsg });
                    if (hostKey === 'admin') io.to('host:admin').emit('admin:toast', { msg: toastMsg });
                    return;
                }
            }
        }

        debouncedSaveToFirebase();
    });

    socket.on('player:sold', (data) => { 
        if (socket.data.role !== 'admin') {
            socket.emit('admin:toast', { msg: '❌ Only admin can mark player sold' });
            return;
        }
        const hostId = socket.data.hostId || 'admin';
        executeSale(data, hostId); 
    });

    // --- RTM Phase 1: Team Sets Price + Match High Bidder ---
    socket.on('rtm:invoke', ({ category, name, rtmTeamId, manualHighBidderId, rtmPrice }) => {
        const hostId=socket.data.hostId; const STATE=getLeague(hostId);
        if (!socket.data.teamId && rtmTeamId) {
            const matchedTeam = STATE.teams.find(t => String(t.id).toUpperCase() === String(rtmTeamId).toUpperCase());
            if (matchedTeam) {
                socket.data.teamId = matchedTeam.id;
                socket.data.role = socket.data.role || 'team';
            }
        }
        if (rtmTeamId && String(socket.data.teamId || '').toUpperCase() !== String(rtmTeamId || '').toUpperCase() && socket.data.role !== 'admin') {
            socket.emit('admin:toast', { msg: '❌ Not authorized to invoke RTM for this franchise', type: 'rtm' });
            return;
        }
        const key = `${category}:${name}`;
        const validation = validateRTMOffer({ category, name, rtmTeamId, rtmPrice }, STATE);
        if (!validation.ok) {
            io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: validation.msg, type: 'rtm' });
            return;
        }
        const highBidder = manualHighBidderId || (STATE.activeBidders ? STATE.activeBidders[key] : null);
        const priceToMatch = validation.price;

        validation.team.rtmUsed = true;
        pauseServerTimer(hostId);
        if (!STATE.rtmImpactLocks) STATE.rtmImpactLocks = {};
        if (!STATE.rtmImpactLocks[key]) STATE.rtmImpactLocks[key] = {};
        STATE.rtmImpactLocks[key][rtmTeamId] = true;

        // If no one else has bid, sell it directly to the RTM team at their chosen RTM amount.
        if (!highBidder || highBidder === rtmTeamId) {
            executeSale({ category, name, price: priceToMatch, teamId: rtmTeamId, isDirect: true, isRTM: true }, hostId);
            return;
        }

        // Send prompt to the high bidder to accept or decline the incremented RTM matching price
        STATE.rtmState = { category, name, rtmTeamId, originalTeamId: highBidder, newPrice: priceToMatch };
        io.to(`host:${hostId.toLowerCase()}`).emit('state:updated', publicState(STATE));
        io.to(`host:${hostId.toLowerCase()}`).emit('rtm:prompt', STATE.rtmState);
        immediateSaveToFirebase();
    });

    // --- RTM Phase 2: High Bidder Responds ---
    socket.on('rtm:respond', ({ accept }) => {
        const hostId=socket.data.hostId; const STATE=getLeague(hostId);
        if(socket.data.role!=='admin' && socket.data.teamId!==STATE.rtmState?.originalTeamId)return;
        if (!STATE.rtmState) return;
        const { category, name, rtmTeamId, originalTeamId, newPrice } = STATE.rtmState;
        
        STATE.rtmState = null;
        io.to(`host:${hostId.toLowerCase()}`).emit('state:updated', publicState(STATE));
        io.to(`host:${hostId.toLowerCase()}`).emit('rtm:cleared');

        if (accept) {
            // Original high bidder matched the new price
            const matched = executeSale({ category, name, price: newPrice, teamId: originalTeamId, isDirect: false, isRTM: false }, hostId);
            if (!matched) executeSale({ category, name, price: newPrice, teamId: rtmTeamId, isDirect: true, isRTM: true }, hostId);
        } else {
            // Original bidder declined, RTM Team wins it at the new price
            executeSale({ category, name, price: newPrice, teamId: rtmTeamId, isDirect: true, isRTM: true }, hostId);
        }
    });

    socket.on('admin:setTeamLogo', async ({ teamId, logoUrl }) => {
        if (!teamId || !logoUrl) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const team = (targetLeague.teams || []).find(t => t.id === teamId);
        if (!team) return;
        team.logo = logoUrl;
        if (hostId.toLowerCase() === 'admin') {
            const adminTeam = (STATE.teams || []).find(t => t.id === teamId);
            if (adminTeam) adminTeam.logo = logoUrl;
        }
        broadcastLeagueUpdate(hostId, targetLeague);
        await immediateSaveToFirebase();
    });

    socket.on('team:submit_database', async ({category,names}={}) => {
        if(socket.data.role!=='team'||!Array.isArray(names)||names.length>500)return;
        const league=getLeague(socket.data.hostId);
        const catObj=(league.categories||[]).find(c=>c.id===category);
        if(!catObj)return;
        const players=league.playersSnapshot[category] ||= [];
        const existing=new Set(players.map(p=>p.name.toLowerCase()));
        const cleanCandidates=[];
        const seenBatch=new Set();
        for(const name of names){
            if(typeof name!=='string'||!name.trim()||name.length>100)continue;
            const cleaned=name.trim();
            const key=cleaned.toLowerCase();
            if(existing.has(key)||seenBatch.has(key))continue;
            seenBatch.add(key);
            cleanCandidates.push(cleaned);
        }
        const teamId=String(socket.data.teamId||'');
        const limit=sanitizeCategoryTeamAddLimit(catObj.teamAddLimit);
        if(limit>0){
            const alreadyAdded=players.filter(p=>String(p.submittedBy||'').toUpperCase()===teamId.toUpperCase()).length;
            const remaining=Math.max(0,limit-alreadyAdded);
            if(cleanCandidates.length>remaining){
                const errMsg=remaining<=0
                    ? `⚠️ Team limit reached for ${category}: max ${limit} player(s) per team`
                    : `⚠️ Limit exceeded for ${category}: you can add ${remaining} more player(s) (max ${limit}, already added ${alreadyAdded})`;
                socket.emit('team:database_error', errMsg);
                socket.emit('admin:toast', { msg: errMsg });
                return;
            }
        }
        let count=0;
        for(const cleaned of cleanCandidates){
            players.push({name:cleaned,price:Number(catObj.base)||0,image:'',positions:[],submittedBy:teamId});
            existing.add(cleaned.toLowerCase());
            count++;
        }
        await immediateSaveToFirebase();broadcastLeagueUpdate(socket.data.hostId,league);socket.emit('team:database_saved',{count});
    });

    socket.on('players:import_excel', async ({ fileName, data, targetCategory = '', createMissingCategories = false } = {}) => {
        const isAdmin = socket.data.role === 'admin';
        const isTeam = socket.data.role === 'team';
        if (!isAdmin && !isTeam) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const leagueSport = getLeagueSport(targetLeague);
        const failImport = (msg) => {
            socket.emit('players:excel_error', { msg });
            socket.emit('admin:toast', { msg });
        };

        const rawName = String(fileName || '').trim();
        if (!/\.(xlsx|xls|csv|txt)$/i.test(rawName)) {
            return failImport('⚠️ Please upload an Excel (.xlsx / .xls) or .csv file');
        }
        if (!data) return failImport('⚠️ Empty file payload received');
        const buf = Buffer.isBuffer(data)
            ? data
            : (data instanceof ArrayBuffer || ArrayBuffer.isView(data))
                ? Buffer.from(data.buffer || data, data.byteOffset || 0, data.byteLength || data.length)
                : (typeof data === 'string' ? Buffer.from(data, 'utf8') : null);
        if (!buf || !buf.length) return failImport('⚠️ Empty Excel file');
        if (buf.length > 2 * 1024 * 1024) return failImport('⚠️ File exceeds 2 MB limit');

        const cleanTargetCat = typeof targetCategory === 'string' && targetCategory.trim()
            ? targetCategory.trim().toUpperCase()
            : '';
        if (cleanTargetCat && !(targetLeague.categories || []).some(c => c.id === cleanTargetCat)) {
            return failImport(`⚠️ Selected category ${cleanTargetCat} does not exist`);
        }

        let sheets;
        try {
            sheets = parseSpreadsheetBuffer(buf, rawName);
        } catch (err) {
            return failImport(`⚠️ Could not read Excel file: ${err.message || 'Invalid format'}`);
        }

        const allowCreate = isAdmin && !!createMissingCategories && !cleanTargetCat;
        const { entries, unmatchedCategories, categories } = interpretImportedSheets({
            sheets,
            league: targetLeague,
            targetCategory: cleanTargetCat,
            allowCreateCategories: allowCreate
        });

        if (!entries.length) {
            const extra = unmatchedCategories.length
                ? ` Unmatched categories: ${unmatchedCategories.slice(0, 5).join(', ')}.`
                : '';
            return failImport(`⚠️ No valid player rows found in ${rawName}.${extra}`);
        }

        if (!targetLeague.playersSnapshot) targetLeague.playersSnapshot = {};
        if (allowCreate) targetLeague.categories = categories;

        // Deduplicate against current players and within import batch
        const grouped = new Map();
        const existingByCat = new Map();
        (targetLeague.categories || []).forEach(c => {
            const list = targetLeague.playersSnapshot[c.id] || [];
            existingByCat.set(c.id, new Set(list.map(p => p.name.toLowerCase())));
        });

        let skippedDuplicates = 0;
        for (const item of entries) {
            const catId = item.categoryId;
            if (!existingByCat.has(catId)) existingByCat.set(catId, new Set());
            const seen = existingByCat.get(catId);
            const nameKey = item.name.toLowerCase();
            if (seen.has(nameKey)) {
                skippedDuplicates++;
                continue;
            }
            seen.add(nameKey);
            if (!grouped.has(catId)) grouped.set(catId, []);
            grouped.get(catId).push(item);
        }

        // Enforce team per-category submission limits before writing anything
        const teamId = String(socket.data.teamId || '');
        if (isTeam) {
            for (const [catId, list] of grouped.entries()) {
                const catObj = (targetLeague.categories || []).find(c => c.id === catId);
                const limit = sanitizeCategoryTeamAddLimit(catObj?.teamAddLimit);
                if (limit > 0) {
                    const existingPlayers = targetLeague.playersSnapshot[catId] || [];
                    const alreadyAdded = existingPlayers.filter(p => String(p.submittedBy || '').toUpperCase() === teamId.toUpperCase()).length;
                    const remaining = Math.max(0, limit - alreadyAdded);
                    if (list.length > remaining) {
                        return failImport(remaining <= 0
                            ? `⚠️ Team limit reached for ${catId}: max ${limit} player(s) per team`
                            : `⚠️ Limit exceeded for ${catId}: Excel has ${list.length} new players, but your team can add at most ${remaining} more (max ${limit})`);
                    }
                }
            }
        }

        let addedCount = 0;
        const touchedCategories = [];
        for (const [catId, list] of grouped.entries()) {
            const catObj = (targetLeague.categories || []).find(c => c.id === catId);
            if (!catObj) continue;
            const targetList = targetLeague.playersSnapshot[catId] ||= [];
            for (const item of list) {
                if (targetList.length >= 500) break;
                const cleanPositions = leagueSport === 'football'
                    ? normalizeFootballPositions(item.rawPositions)
                    : normalizePlayerPositions(item.rawPositions);
                targetList.push({
                    name: item.name,
                    price: item.price !== null ? item.price : (Number(catObj.base) || 0),
                    image: null,
                    jerseyNumber: sanitizeJerseyNumber(item.jerseyNumber),
                    positions: cleanPositions,
                    ...(isTeam ? { submittedBy: teamId } : {})
                });
                addedCount++;
            }
            touchedCategories.push(catId);
        }

        if (hostId.toLowerCase() === 'admin') {
            STATE.categories = targetLeague.categories;
            STATE.playersSnapshot = targetLeague.playersSnapshot;
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        await immediateSaveToFirebase();
        const summary = `✅ Imported ${addedCount} player(s) across ${touchedCategories.length} categor${touchedCategories.length === 1 ? 'y' : 'ies'}${skippedDuplicates ? ` (${skippedDuplicates} duplicate skipped)` : ''}${unmatchedCategories.length ? ` · Unmatched: ${unmatchedCategories.slice(0, 3).join(', ')}` : ''}`;
        socket.emit('players:excel_imported', { addedCount, skippedDuplicates, categories: touchedCategories, unmatchedCategories });
        socket.emit('admin:toast', { msg: summary });
    });
    socket.on('players:save', async ({ category, players } = {}) => {
        if (typeof category !== 'string' || !Array.isArray(players) || players.length > 500) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const catObj = (targetLeague.categories || []).find(c => c.id === category);
        if (!catObj) return;

        const leagueSport = getLeagueSport(targetLeague);
        const sanitizedPlayers = [];
        const seenNames = new Set();
        for (const p of players) {
            if (!p || typeof p.name !== 'string') continue;
            const cleanName = p.name.trim().slice(0, 100);
            if (!cleanName || seenNames.has(cleanName.toLowerCase())) continue;
            seenNames.add(cleanName.toLowerCase());
            const parsedPrice = Number(p.price);
            const rawPositions = p.positions ?? p.position;
            const cleanPositions = leagueSport === 'football'
                ? normalizeFootballPositions(rawPositions)
                : normalizePlayerPositions(rawPositions);
            sanitizedPlayers.push({
                name: cleanName,
                price: Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : (Number(catObj.base) || 0),
                image: sanitizeImageUrl(p.image) || null,
                jerseyNumber: sanitizeJerseyNumber(p.jerseyNumber ?? p.jersey ?? p.number),
                positions: cleanPositions,
                ...(p.submittedBy ? { submittedBy: String(p.submittedBy).slice(0, 40) } : {})
            });
        }

        if (!targetLeague.playersSnapshot) targetLeague.playersSnapshot = {};
        targetLeague.playersSnapshot[category] = sanitizedPlayers;
        targetLeague.lotteryQueue = (targetLeague.lotteryQueue || []).map(qp => {
            if (qp.category !== category) return qp;
            const updated = sanitizedPlayers.find(p => p.name === qp.name);
            return updated ? { ...qp, image: updated.image, name: updated.name, jerseyNumber: updated.jerseyNumber, positions: updated.positions, base: qp.base } : qp;
        });

        if (targetLeague.currentActivePlayer && targetLeague.currentActivePlayer.category === category) {
            const updatedActive = sanitizedPlayers.find(p => p.name === targetLeague.currentActivePlayer.name);
            if (updatedActive) {
                targetLeague.currentActivePlayer = {
                    ...targetLeague.currentActivePlayer,
                    ...updatedActive,
                    image: updatedActive.image,
                    jerseyNumber: updatedActive.jerseyNumber,
                    positions: updatedActive.positions
                };
                io.to(`host:${hostId.toLowerCase()}`).emit('popup:update_image', { imageUrl: targetLeague.currentActivePlayer.image, jerseyNumber: updatedActive.jerseyNumber, positions: targetLeague.currentActivePlayer.positions });
            }
        }

        if (hostId.toLowerCase() === 'admin') {
            STATE.playersSnapshot = targetLeague.playersSnapshot;
            STATE.lotteryQueue = targetLeague.lotteryQueue;
            STATE.currentActivePlayer = targetLeague.currentActivePlayer;
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        await immediateSaveToFirebase();
    });

    socket.on('players:clear', async ({ category }) => {
        if (!category) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);

        (targetLeague.teams || []).forEach(t => {
            if (t?.purchases?.[category]) {
                t.purse = (Number(t.purse) || 0) + getTeamSpentAmount(targetLeague, t, category);
                delete t.purchases[category];
            }
        });
        clearKeysForCategoryOrPlayer(targetLeague, category, null);

        if (!targetLeague.playersSnapshot) targetLeague.playersSnapshot = {};
        targetLeague.playersSnapshot[category] = [];
        targetLeague.lotteryQueue = (targetLeague.lotteryQueue || []).filter(p => p.category !== category);

        if (hostId.toLowerCase() === 'admin') {
            STATE.playersSnapshot = targetLeague.playersSnapshot;
            STATE.lotteryQueue = targetLeague.lotteryQueue;
            STATE.teams = targetLeague.teams;
            STATE.soldPrices = targetLeague.soldPrices;
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        await immediateSaveToFirebase();
    });

    socket.on('admin:updateCategory', async ({ id, base, increment, teamAddLimit } = {}) => {
        if (!id) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const cat = (targetLeague.categories || []).find(c => c.id === id);
        if (!cat) return;

        const leagueSport = getLeagueSport(targetLeague);
        const parsedBase = Number(base);
        const parsedInc = Number(increment);
        if (!Number.isFinite(parsedBase) || parsedBase < 0) {
            return socket.emit('admin:toast', { msg: '⚠️ Enter a valid non-negative Base Bid' });
        }
        if (!Number.isFinite(parsedInc) || parsedInc < 0 || (leagueSport !== 'badminton' && parsedInc <= 0)) {
            return socket.emit('admin:toast', { msg: '⚠️ Bid Step must be greater than 0' });
        }

        const oldBase = Number(cat.base) || 0;
        cat.base = parsedBase;
        cat.increment = parsedInc;
        if (teamAddLimit !== undefined) {
            cat.teamAddLimit = sanitizeCategoryTeamAddLimit(teamAddLimit);
        }

        const teams = targetLeague.teams || [];
        const catPlayers = (targetLeague.playersSnapshot && targetLeague.playersSnapshot[id]) || [];
        catPlayers.forEach(p => {
            const isSold = teams.some(t => teamHasPurchasedPlayer(t, id, p.name));
            if (!isSold && (p.price === undefined || p.price === null || Number(p.price) === oldBase)) {
                p.price = parsedBase;
            }
        });

        if (Array.isArray(targetLeague.lotteryQueue)) {
            targetLeague.lotteryQueue.forEach(qp => {
                if (qp.category === id) qp.base = parsedBase;
            });
        }

        if (targetLeague.currentActivePlayer && targetLeague.currentActivePlayer.category === id) {
            const activeKey = `${id}:${targetLeague.currentActivePlayer.name}`;
            targetLeague.currentActivePlayer.base = parsedBase;
            const highBidder = targetLeague.activeBidders && targetLeague.activeBidders[activeKey];
            const curBid = targetLeague.activeBids && targetLeague.activeBids[activeKey];
            if (!highBidder && (curBid === undefined || curBid === null || Number(curBid) === oldBase)) {
                if (!targetLeague.activeBids) targetLeague.activeBids = {};
                targetLeague.activeBids[activeKey] = parsedBase;
                targetLeague.currentActivePlayer.currentPrice = parsedBase;
            }
        }

        if (hostId.toLowerCase() === 'admin') {
            STATE.categories = targetLeague.categories;
            STATE.playersSnapshot = targetLeague.playersSnapshot;
            STATE.lotteryQueue = targetLeague.lotteryQueue;
            STATE.currentActivePlayer = targetLeague.currentActivePlayer;
            STATE.activeBids = targetLeague.activeBids;
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', {
            msg: `✅ ${cat.id} updated: Base ৳${cat.base} · Step ৳${cat.increment}`
        });
        await immediateSaveToFirebase();
    });

    socket.on('admin:setCategoryLimit', async ({ id, teamAddLimit } = {}) => {
        if (!id) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const cat = (targetLeague.categories || []).find(c => c.id === id);
        if (!cat) return;
        cat.teamAddLimit = sanitizeCategoryTeamAddLimit(teamAddLimit);
        if (hostId.toLowerCase() === 'admin') {
            STATE.categories = targetLeague.categories;
        }
        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', {
            msg: cat.teamAddLimit > 0
                ? `${cat.id} team add limit set to ${cat.teamAddLimit} player(s) per team`
                : `${cat.id} team add limit set to Unlimited`
        });
        await immediateSaveToFirebase();
    });

    socket.on('admin:deleteCategory', async ({ id }) => {
        if (!id) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);

        (targetLeague.teams || []).forEach(t => {
            if (t?.purchases?.[id]) {
                t.purse = (Number(t.purse) || 0) + getTeamSpentAmount(targetLeague, t, id);
                delete t.purchases[id];
            }
        });
        clearKeysForCategoryOrPlayer(targetLeague, id, null);

        targetLeague.categories = (targetLeague.categories || []).filter(c => c.id !== id);
        if (targetLeague.playersSnapshot) delete targetLeague.playersSnapshot[id];
        targetLeague.lotteryQueue = (targetLeague.lotteryQueue || []).filter(p => p.category !== id);

        if (hostId.toLowerCase() === 'admin') {
            STATE.categories = targetLeague.categories;
            if (STATE.playersSnapshot) delete STATE.playersSnapshot[id];
            STATE.lotteryQueue = targetLeague.lotteryQueue;
            STATE.teams = targetLeague.teams;
            STATE.soldPrices = targetLeague.soldPrices;
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `Category ${id} deleted` });
        await immediateSaveToFirebase();
    });

    socket.on('admin:move_player_category', async ({ sourceCategory, targetCategory, playerName }) => {
        if (!sourceCategory || !targetCategory || !playerName || sourceCategory === targetCategory) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);

        if (!targetLeague.playersSnapshot || !targetLeague.playersSnapshot[sourceCategory] || !targetLeague.playersSnapshot[targetCategory]) return;
        
        const index = targetLeague.playersSnapshot[sourceCategory].findIndex(p => p.name === playerName);
        if (index === -1) return;
        
        const targetCatObj = (targetLeague.categories || []).find(c => c.id === targetCategory);
        const targetBasePrice = Number(targetCatObj?.base) || 0;
        const targetIncrement = Number(targetCatObj?.increment) || 0;

        const [movedPlayer] = targetLeague.playersSnapshot[sourceCategory].splice(index, 1);
        movedPlayer.category = targetCategory;
        if (targetCatObj) {
            movedPlayer.base = targetBasePrice;
            movedPlayer.price = targetBasePrice;
            movedPlayer.increment = targetIncrement;
        }
        targetLeague.playersSnapshot[targetCategory].push(movedPlayer);

        const oldKey = `${sourceCategory}:${playerName}`;
        const newKey = `${targetCategory}:${playerName}`;

        if (targetLeague.previousOwners && targetLeague.previousOwners[oldKey]) {
            targetLeague.previousOwners[newKey] = targetLeague.previousOwners[oldKey];
            delete targetLeague.previousOwners[oldKey];
        }
        if (targetLeague.activeBids) {
            targetLeague.activeBids[newKey] = targetBasePrice;
            delete targetLeague.activeBids[oldKey];
        }
        if (targetLeague.activeBidders && targetLeague.activeBidders[oldKey]) {
            targetLeague.activeBidders[newKey] = targetLeague.activeBidders[oldKey];
            delete targetLeague.activeBidders[oldKey];
        }
        if (targetLeague.soldPrices && targetLeague.soldPrices[oldKey] !== undefined) {
            targetLeague.soldPrices[newKey] = targetBasePrice;
            delete targetLeague.soldPrices[oldKey];
        }
        if (targetLeague.directSigns && targetLeague.directSigns[oldKey]) {
            targetLeague.directSigns[newKey] = true;
            delete targetLeague.directSigns[oldKey];
        }
        if (targetLeague.rtmEvents && targetLeague.rtmEvents[oldKey]) {
            targetLeague.rtmEvents[newKey] = true;
            delete targetLeague.rtmEvents[oldKey];
        }
        if (targetLeague.unsoldPlayers && targetLeague.unsoldPlayers[oldKey]) {
            targetLeague.unsoldPlayers[newKey] = true;
            delete targetLeague.unsoldPlayers[oldKey];
        }

        (targetLeague.teams || []).forEach(t => {
            if (removeTeamPurchase(t, sourceCategory, playerName)) {
                addTeamPurchase(t, targetCategory, playerName, getLeagueSport(targetLeague));
            }
        });

        if (targetLeague.lotteryQueue && Array.isArray(targetLeague.lotteryQueue)) {
            targetLeague.lotteryQueue.forEach(qp => {
                if (qp.category === sourceCategory && qp.name === playerName) {
                    qp.category = targetCategory;
                    if (targetCatObj) qp.base = targetBasePrice;
                }
            });
        }

        if (targetLeague.currentActivePlayer && targetLeague.currentActivePlayer.category === sourceCategory && targetLeague.currentActivePlayer.name === playerName) {
            targetLeague.currentActivePlayer.category = targetCategory;
            if (targetCatObj) {
                targetLeague.currentActivePlayer.base = targetBasePrice;
                targetLeague.currentActivePlayer.currentPrice = targetBasePrice;
            }
        }

        if (hostId.toLowerCase() === 'admin') {
            STATE.playersSnapshot = targetLeague.playersSnapshot;
            STATE.categories = targetLeague.categories;
            STATE.teams = targetLeague.teams;
            STATE.soldPrices = targetLeague.soldPrices;
            STATE.activeBids = targetLeague.activeBids;
            STATE.activeBidders = targetLeague.activeBidders;
            STATE.previousOwners = targetLeague.previousOwners;
            STATE.directSigns = targetLeague.directSigns;
            STATE.rtmEvents = targetLeague.rtmEvents;
            STATE.unsoldPlayers = targetLeague.unsoldPlayers;
            STATE.lotteryQueue = targetLeague.lotteryQueue;
            STATE.currentActivePlayer = targetLeague.currentActivePlayer;
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `🚚 Moved ${playerName} to ${targetCategory} (Base: ৳${targetBasePrice}, Step: ৳${targetIncrement})` });
        await immediateSaveToFirebase();
    });

    socket.on('admin:updateConfig', async (newConfig) => {
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);

        if (newConfig.teams && Array.isArray(newConfig.teams)) {
            if(newConfig.teams.some(t=>!t||typeof t.id!=='string'||!t.id.trim()||typeof t.name!=='string'||!t.name.trim()||typeof t.password!=='string'||!t.password.trim()||!Number.isFinite(Number(t.purse))||Number(t.purse)<0)||new Set(newConfig.teams.map(t=>t.id.toUpperCase())).size!==newConfig.teams.length)return socket.emit('admin:toast',{msg:'Teams require unique IDs, names, passwords, and valid purses'});
            targetLeague.teams = newConfig.teams.map(nt => {
                const ot = (targetLeague.teams || []).find(t => t.id === nt.id); 
                const preservedPassword = (nt.password && String(nt.password).trim() !== '')
                    ? String(nt.password).trim()
                    : (ot && ot.password ? String(ot.password).trim() : '123');
                const otHadPurchases = ot && getAllTeamPurchases(ot).length > 0;
                const resolvedPurse = Number(nt.purse);
                const resolvedInitialPurse = (!ot || !otHadPurchases)
                    ? resolvedPurse
                    : (Number.isFinite(Number(nt.initialPurse)) ? Number(nt.initialPurse) : (Number.isFinite(Number(ot.initialPurse)) ? Number(ot.initialPurse) : undefined));
                return { 
                    ...nt, 
                    password: preservedPassword,
                    ...(resolvedInitialPurse !== undefined ? { initialPurse: resolvedInitialPurse } : {}),
                    purchases: (nt.purchases !== undefined) ? nt.purchases : (ot && ot.purchases ? ot.purchases : {}),
                    positionLimits: sanitizePositionLimits(nt.positionLimits !== undefined ? nt.positionLimits : ot?.positionLimits),
                    impactActive: (nt.impactActive !== undefined) ? nt.impactActive : (ot ? ot.impactActive : false),
                    rtmUsed: (nt.rtmUsed !== undefined) ? nt.rtmUsed : (ot ? ot.rtmUsed : false)
                };
            });
            if (hostId.toLowerCase() === 'admin') {
                STATE.teams = targetLeague.teams;
            }
        }
        if (newConfig.impactAmount !== undefined) {
            if (!targetLeague.config) targetLeague.config = {};
            const parsedImpact = Number(newConfig.impactAmount);
            targetLeague.config.impactAmount = (Number.isFinite(parsedImpact) && parsedImpact > 0) ? parsedImpact : 0;
            if (hostId.toLowerCase() === 'admin') {
                if (!STATE.config) STATE.config = {};
                STATE.config.impactAmount = targetLeague.config.impactAmount;
            }
        }
        if (newConfig.categories && Array.isArray(newConfig.categories)) {
            targetLeague.categories = newConfig.categories
                .filter(c => c && typeof c.id === 'string' && c.id.trim())
                .map(c => ({
                    ...c,
                    id: c.id.trim().toUpperCase().slice(0, 40),
                    name: String(c.name || c.id).trim().slice(0, 80),
                    base: Math.max(0, Number(c.base) || 0),
                    increment: Math.max(0, Number(c.increment) || 0),
                    teamAddLimit: sanitizeCategoryTeamAddLimit(c.teamAddLimit)
                }));
            if (hostId.toLowerCase() === 'admin') {
                STATE.categories = targetLeague.categories;
            }
        }
        if (newConfig.previousOwners !== undefined && newConfig.previousOwners && typeof newConfig.previousOwners === 'object' && !Array.isArray(newConfig.previousOwners)) {
            const cleanOwners = {};
            Object.entries(newConfig.previousOwners).forEach(([k, v]) => {
                if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) {
                    cleanOwners[k] = v.trim();
                }
            });
            targetLeague.previousOwners = cleanOwners;
            if (hostId.toLowerCase() === 'admin') {
                STATE.previousOwners = targetLeague.previousOwners;
            }
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        await immediateSaveToFirebase();
    });

    socket.on('admin:resetAll', async () => { 
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);

        // 1. Gather all players to permanently purge from Firebase Storage
        const allPlayers = [];
        if (targetLeague.playersSnapshot) {
            Object.values(targetLeague.playersSnapshot).forEach(list => {
                if (Array.isArray(list)) allPlayers.push(...list);
            });
        }
        if (targetLeague.currentActivePlayer) allPlayers.push(targetLeague.currentActivePlayer);
        if (Array.isArray(targetLeague.lotteryQueue)) allPlayers.push(...targetLeague.lotteryQueue);

        // 2. Permanently delete player image files from Firebase Cloud Storage
        await deletePlayersFromFirebaseStorage(allPlayers);

        // 3. Reset all players, queues, bids, sales from target league
        targetLeague.playersSnapshot = {};
        targetLeague.lotteryQueue = []; 
        targetLeague.unsoldPlayers = {}; 
        targetLeague.activeBids = {}; 
        targetLeague.activeBidders = {}; 
        targetLeague.previousOwners = {}; 
        targetLeague.soldPrices = {}; 
        targetLeague.directSigns = {}; 
        targetLeague.rtmEvents = {}; 
        targetLeague.rtmImpactLocks = {}; 
        targetLeague.rtmState = null; 
        targetLeague.currentActivePlayer = null;
        targetLeague.pickedPlayerCode = null;
        targetLeague.biddingActive = false; 
        targetLeague.codeShuffleActive = false;
        targetLeague.badmintonDraft = getDefaultBadmintonDraft();

        // 4. Reset franchise purses and clear all roster purchases
        if (targetLeague.teams && Array.isArray(targetLeague.teams)) {
            targetLeague.teams.forEach(t => { 
                t.purse = 500; 
                t.purchases = {}; 
                t.impactUsed = false; 
                t.impactActive = false; 
                t.directSignUsed = false; 
                t.rtmUsed = false; 
            });
        }

        // 5. Also sync default STATE if admin
        if (hostId === 'admin') {
            STATE.playersSnapshot = {};
            STATE.lotteryQueue = [];
            STATE.unsoldPlayers = {};
            STATE.currentActivePlayer = null;
            STATE.pickedPlayerCode = null;
            STATE.activeBids = {};
            STATE.activeBidders = {};
            STATE.previousOwners = {};
            STATE.soldPrices = {};
            STATE.directSigns = {};
            STATE.rtmEvents = {};
            STATE.rtmImpactLocks = {};
            STATE.rtmState = null;
            STATE.biddingActive = false;
            STATE.codeShuffleActive = false;
            if (STATE.teams && Array.isArray(STATE.teams)) {
                STATE.teams.forEach(t => { 
                    t.purse = 500; 
                    t.purchases = {}; 
                    t.impactUsed = false; 
                    t.impactActive = false; 
                    t.directSignUsed = false; 
                    t.rtmUsed = false; 
                });
            }
        }

        // 6. Delete standalone player documents from Firestore if collection exists
        if (db) {
            try {
                const playersCol = db.collection('players');
                const snap = await playersCol.get();
                if (!snap.empty) {
                    const batch = db.batch();
                    snap.docs.forEach(doc => batch.delete(doc.ref));
                    await batch.commit();
                    console.log(`[Firestore] Master Reset: Deleted ${snap.docs.length} standalone player documents`);
                }
            } catch (e) {
                console.warn("[Firestore] Standalone players collection note:", e.message);
            }
        }

        TIMER_STATE = { paused: false, time: 30 };
        clearInterval(serverTimerInterval);

        const canonicalHost = (hostId || 'admin').toLowerCase();
        io.to(`host:${canonicalHost}`).emit('popup:close');
        io.to(`host:${canonicalHost}`).emit('timer:sync', TIMER_STATE);
        io.to(`host:${canonicalHost}`).emit('rtm:cleared');
        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${canonicalHost}`).emit('admin:toast', { msg: `🚨 Master Reset: All players deleted from database & Firebase Storage` });

        await immediateSaveToFirebase(); 
    });

    socket.on('admin:clear_all_players', async () => {
        if (socket.data.role !== 'admin') return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const canonicalHost = (hostId || 'admin').toLowerCase();

        // 1. Gather all players to permanently purge from Firebase Storage
        const allPlayers = [];
        if (targetLeague.playersSnapshot) {
            Object.values(targetLeague.playersSnapshot).forEach(list => {
                if (Array.isArray(list)) allPlayers.push(...list);
            });
        }
        if (targetLeague.currentActivePlayer) allPlayers.push(targetLeague.currentActivePlayer);
        if (Array.isArray(targetLeague.lotteryQueue)) allPlayers.push(...targetLeague.lotteryQueue);

        // 2. Permanently delete player image files from Firebase Cloud Storage
        await deletePlayersFromFirebaseStorage(allPlayers);

        // 3. Purge all players, queues, bids, sales from target league
        targetLeague.playersSnapshot = {};
        targetLeague.lotteryQueue = [];
        targetLeague.unsoldPlayers = {};
        targetLeague.currentActivePlayer = null;
        targetLeague.pickedPlayerCode = null;
        targetLeague.activeBids = {};
        targetLeague.activeBidders = {};
        targetLeague.soldPrices = {};
        targetLeague.previousOwners = {};
        targetLeague.directSigns = {};
        targetLeague.rtmEvents = {};
        targetLeague.rtmImpactLocks = {};
        targetLeague.rtmState = null;
        targetLeague.biddingActive = false;
        targetLeague.codeShuffleActive = false;
        targetLeague.badmintonDraft = getDefaultBadmintonDraft();

        // 4. Remove all player purchases from team rosters
        if (targetLeague.teams && Array.isArray(targetLeague.teams)) {
            targetLeague.teams.forEach(t => {
                t.purchases = {};
            });
        }

        // 5. Also sync default STATE if admin
        if (canonicalHost === 'admin') {
            STATE.playersSnapshot = {};
            STATE.lotteryQueue = [];
            STATE.unsoldPlayers = {};
            STATE.currentActivePlayer = null;
            STATE.pickedPlayerCode = null;
            STATE.activeBids = {};
            STATE.activeBidders = {};
            STATE.soldPrices = {};
            STATE.previousOwners = {};
            STATE.directSigns = {};
            STATE.rtmEvents = {};
            STATE.rtmImpactLocks = {};
            STATE.rtmState = null;
            STATE.biddingActive = false;
            STATE.codeShuffleActive = false;
            if (STATE.teams && Array.isArray(STATE.teams)) {
                STATE.teams.forEach(t => {
                    t.purchases = {};
                });
            }
        }

        // 6. Delete standalone player documents from Firestore if collection exists
        if (db) {
            try {
                const playersCol = db.collection('players');
                const snap = await playersCol.get();
                if (!snap.empty) {
                    const batch = db.batch();
                    snap.docs.forEach(doc => batch.delete(doc.ref));
                    await batch.commit();
                    console.log(`[Firestore] Deleted ${snap.docs.length} standalone player documents`);
                }
            } catch (e) {
                console.warn("[Firestore] Standalone players collection note:", e.message);
            }
        }

        io.to(`host:${canonicalHost}`).emit('popup:close');
        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${canonicalHost}`).emit('admin:toast', { msg: `🗑️ All players permanently deleted (including Firebase Storage)` });
        await immediateSaveToFirebase();
    });

    socket.on('admin:deletePlayer', async ({ category, name }) => {
        if (socket.data.role !== 'admin') return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const canonicalHost = (hostId || 'admin').toLowerCase();
        
        let deletedPlayer = null;
        if (targetLeague.playersSnapshot && Array.isArray(targetLeague.playersSnapshot[category])) {
            const idx = targetLeague.playersSnapshot[category].findIndex(p => p.name === name);
            if (idx !== -1) {
                [deletedPlayer] = targetLeague.playersSnapshot[category].splice(idx, 1);
            }
        }

        if (deletedPlayer) {
            await deletePlayersFromFirebaseStorage([deletedPlayer]);
        }

        const key = `${category}:${name}`;
        if (targetLeague.soldPrices) delete targetLeague.soldPrices[key];
        if (targetLeague.activeBids) delete targetLeague.activeBids[key];
        if (targetLeague.activeBidders) delete targetLeague.activeBidders[key];
        if (targetLeague.previousOwners) delete targetLeague.previousOwners[key];
        if (targetLeague.directSigns) delete targetLeague.directSigns[key];
        if (targetLeague.rtmEvents) delete targetLeague.rtmEvents[key];
        if (targetLeague.unsoldPlayers) delete targetLeague.unsoldPlayers[key];
        if (targetLeague.rtmImpactLocks) delete targetLeague.rtmImpactLocks[key];
        targetLeague.lotteryQueue = (targetLeague.lotteryQueue || []).filter(p => !(p.category === category && p.name === name));
        if (targetLeague.currentActivePlayer && targetLeague.currentActivePlayer.name === name) {
            targetLeague.currentActivePlayer = null;
            io.to(`host:${canonicalHost}`).emit('popup:close');
        }

        // Remove from team purchases
        (targetLeague.teams || []).forEach(t => {
            removeTeamPurchase(t, category, name);
        });

        if (canonicalHost === 'admin') {
            if (STATE.playersSnapshot && Array.isArray(STATE.playersSnapshot[category])) {
                STATE.playersSnapshot[category] = STATE.playersSnapshot[category].filter(p => p.name !== name);
            }
            if (STATE.soldPrices) delete STATE.soldPrices[key];
            if (STATE.activeBids) delete STATE.activeBids[key];
            if (STATE.activeBidders) delete STATE.activeBidders[key];
            (STATE.teams || []).forEach(t => {
                removeTeamPurchase(t, category, name);
            });
        }

        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${canonicalHost}`).emit('admin:toast', { msg: `🗑️ Player "${name}" deleted from database & storage` });
        await immediateSaveToFirebase();
    });

    socket.on('schedule:save', async (scheduleData) => {
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const canonicalHost = (hostId || 'admin').toLowerCase();
        targetLeague.schedule = scheduleData || { teamNumbers: {}, matches: [] };
        if (canonicalHost === 'admin') {
            STATE.schedule = targetLeague.schedule;
        }
        io.to(`host:${canonicalHost}`).emit('schedule:updated', targetLeague.schedule);
        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${canonicalHost}`).emit('admin:toast', { msg: 'Tournament schedule updated & published!' });
        await immediateSaveToFirebase();
    });

    socket.on('schedule:reset', async () => {
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        const canonicalHost = (hostId || 'admin').toLowerCase();
        targetLeague.schedule = { teamNumbers: {}, matches: [] };
        if (canonicalHost === 'admin') {
            STATE.schedule = targetLeague.schedule;
        }
        io.to(`host:${canonicalHost}`).emit('schedule:updated', targetLeague.schedule);
        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${canonicalHost}`).emit('admin:toast', { msg: 'Tournament schedule reset' });
        await immediateSaveToFirebase();
    });

    // --- BADMINTON TEAM LOTTERY & CAPTAIN PICK DRAFT ---
    socket.on('badminton:start_lottery', async ({ maxPicksPerTeam } = {}) => {
        if (socket.data.role !== 'admin') return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        if (getLeagueSport(targetLeague) !== 'badminton') {
            return socket.emit('admin:toast', { msg: 'Team lottery is only available for Badminton rooms' });
        }
        const teams = targetLeague.teams || [];
        if (teams.length < 2) {
            return socket.emit('admin:toast', { msg: '⚠️ Configure at least 2 teams before running the lottery' });
        }
        const availablePlayers = [];
        (targetLeague.categories || []).forEach(cat => {
            ((targetLeague.playersSnapshot && targetLeague.playersSnapshot[cat.id]) || []).forEach(p => {
                if (!teams.some(t => teamHasPurchasedPlayer(t, cat.id, p.name))) {
                    availablePlayers.push({ category: cat.id, name: p.name });
                }
            });
        });
        if (!availablePlayers.length) {
            return socket.emit('admin:toast', { msg: '⚠️ Add available players before starting the Badminton draft' });
        }

        const parsedMax = (maxPicksPerTeam !== '' && maxPicksPerTeam !== null && maxPicksPerTeam !== undefined)
            ? Math.floor(Number(maxPicksPerTeam))
            : null;
        const cleanMax = (parsedMax && Number.isFinite(parsedMax) && parsedMax > 0) ? Math.min(parsedMax, 50) : null;
        const shuffledOrder = fisherYatesShuffle(teams.map(t => t.id));
        const existingPicks = Array.isArray(targetLeague.badmintonDraft?.picks) ? targetLeague.badmintonDraft.picks : [];

        // Find first team in shuffled order that can still pick
        let firstIdx = 0;
        if (cleanMax) {
            const idx = shuffledOrder.findIndex(tid => {
                const t = teams.find(x => x.id === tid);
                return t && getAllTeamPurchases(t).length < cleanMax;
            });
            if (idx === -1) {
                return socket.emit('admin:toast', { msg: 'All teams have already reached the max picks limit' });
            }
            firstIdx = idx;
        }

        targetLeague.badmintonDraft = {
            phase: 'picking',
            order: shuffledOrder,
            turnIndex: firstIdx,
            round: 1,
            maxPicksPerTeam: cleanMax,
            picks: existingPicks,
            startedAt: Date.now()
        };
        if (hostId.toLowerCase() === 'admin') STATE.badmintonDraft = targetLeague.badmintonDraft;

        const firstTeam = teams.find(t => t.id === shuffledOrder[firstIdx]);
        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: `🎲 Lottery complete! #1 Pick: ${firstTeam ? firstTeam.name : shuffledOrder[firstIdx]}` });
        await immediateSaveToFirebase();
    });

    socket.on('badminton:pick_player', async ({ category, name } = {}) => {
        if (!category || !name) return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        if (getLeagueSport(targetLeague) !== 'badminton') return;

        const draft = targetLeague.badmintonDraft;
        if (!draft || draft.phase !== 'picking' || !Array.isArray(draft.order) || !draft.order.length) {
            return socket.emit('admin:toast', { msg: '⚠️ Run the team lottery first before picking players' });
        }

        const currentTeamId = draft.order[draft.turnIndex];
        if (socket.data.role !== 'admin' && String(socket.data.teamId || '').toUpperCase() !== String(currentTeamId || '').toUpperCase()) {
            return socket.emit('admin:toast', { msg: '⏳ Wait for your turn! Another team captain is picking now' });
        }

        const teams = targetLeague.teams || [];
        const team = teams.find(t => t.id === currentTeamId);
        if (!team) return;

        const player = ((targetLeague.playersSnapshot && targetLeague.playersSnapshot[category]) || []).find(p => p.name === name);
        const cat = (targetLeague.categories || []).find(c => c.id === category);
        if (!player || !cat) return;

        if (teams.some(t => teamHasPurchasedPlayer(t, category, name))) {
            return socket.emit('admin:toast', { msg: `⚠️ ${name} has already been picked` });
        }
        if (draft.maxPicksPerTeam && getAllTeamPurchases(team).length >= draft.maxPicksPerTeam) {
            return socket.emit('admin:toast', { msg: `⚠️ ${team.name} has already reached ${draft.maxPicksPerTeam} picks` });
        }

        addTeamPurchase(team, category, name, 'badminton');
        if (!targetLeague.soldPrices) targetLeague.soldPrices = {};
        targetLeague.soldPrices[`${category}:${name}`] = Number(cat.base) || 0;

        draft.picks = Array.isArray(draft.picks) ? draft.picks : [];
        const pickNumber = draft.picks.length + 1;
        draft.picks.push({
            round: draft.round || 1,
            pickNumber,
            teamId: team.id,
            category,
            name,
            pickedAt: Date.now()
        });

        // Count remaining unpicked players
        let remainingPlayers = 0;
        (targetLeague.categories || []).forEach(c => {
            ((targetLeague.playersSnapshot && targetLeague.playersSnapshot[c.id]) || []).forEach(p => {
                if (!teams.some(t => teamHasPurchasedPlayer(t, c.id, p.name))) remainingPlayers++;
            });
        });

        if (remainingPlayers === 0) {
            draft.phase = 'completed';
        } else {
            // Advance 1st -> last, wrapping to next round
            let nextIdx = draft.turnIndex;
            let nextRound = draft.round || 1;
            let foundNext = false;
            for (let step = 1; step <= draft.order.length; step++) {
                const candidate = (draft.turnIndex + step) % draft.order.length;
                if (candidate <= nextIdx && step > 0) {
                    // Wrapped past the last team
                }
                const wrapped = (draft.turnIndex + step) >= draft.order.length;
                const candTeam = teams.find(t => t.id === draft.order[candidate]);
                if (candTeam && (!draft.maxPicksPerTeam || getAllTeamPurchases(candTeam).length < draft.maxPicksPerTeam)) {
                    nextIdx = candidate;
                    if (wrapped) nextRound += 1;
                    foundNext = true;
                    break;
                }
            }
            if (!foundNext) {
                draft.phase = 'completed';
            } else {
                draft.turnIndex = nextIdx;
                draft.round = nextRound;
            }
        }

        if (hostId.toLowerCase() === 'admin') {
            STATE.teams = targetLeague.teams;
            STATE.soldPrices = targetLeague.soldPrices;
            STATE.badmintonDraft = targetLeague.badmintonDraft;
        }

        const nextTeam = draft.phase === 'picking' ? teams.find(t => t.id === draft.order[draft.turnIndex]) : null;
        const msg = draft.phase === 'completed'
            ? `🏸 #${pickNumber} ${team.name} picked ${name} — Draft Complete!`
            : `🏸 #${pickNumber} ${team.name} picked ${name} · Next: ${nextTeam ? nextTeam.name : draft.order[draft.turnIndex]}`;
        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostId.toLowerCase()}`).emit('badminton:picked', { pickNumber, teamId: team.id, category, name, phase: draft.phase });
        io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg });
        await immediateSaveToFirebase();
    });

    socket.on('badminton:reset_draft', async ({ clearPicks = false } = {}) => {
        if (socket.data.role !== 'admin') return;
        const hostId = socket.data.hostId || 'admin';
        const targetLeague = getLeague(hostId);
        if (getLeagueSport(targetLeague) !== 'badminton') return;

        targetLeague.badmintonDraft = getDefaultBadmintonDraft();
        if (clearPicks) {
            (targetLeague.teams || []).forEach(t => { t.purchases = {}; });
            targetLeague.soldPrices = {};
        }
        if (hostId.toLowerCase() === 'admin') {
            STATE.badmintonDraft = targetLeague.badmintonDraft;
            if (clearPicks) {
                STATE.teams = targetLeague.teams;
                STATE.soldPrices = targetLeague.soldPrices;
            }
        }
        broadcastLeagueUpdate(hostId, targetLeague);
        io.to(`host:${hostId.toLowerCase()}`).emit('admin:toast', { msg: clearPicks ? '↺ Badminton draft & picks reset' : '↺ Badminton lottery order reset' });
        await immediateSaveToFirebase();
    });
});

process.on('unhandledRejection', (reason) => {
    console.error('[Server] Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[Server] Uncaught exception:', err);
});

loadFromFirebase().then(() => { server.listen(PORT, () => console.log(`Running on ${PORT}`)); });
