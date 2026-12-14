// Checks the vendor parts rules on made-up rows. Run: node scripts/test-production-vendors.mjs
import assert from 'node:assert/strict';
import { cleanCatalogParts, cleanItemNumber, cleanPart, cleanPrice, cleanVendor, matchPriceRows, partKey, storageName } from '../api/_lib/productionVendors.js';
import { canSeePrices, isVendorAction } from '../api/_lib/productionVendorsApi.js';
import { nonPartReason } from '../src/components/production/reviewHints.js';
import { caldoorPageParts, joinTiles, nameParts } from '../src/components/production/catalogReader.js';
import { hafelePageParts } from '../src/components/production/hafeleReader.js';
import { findDomains, guessReader, guessVendor, hostOf, nameKey } from '../src/components/production/vendorMatch.js';

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
};

check('part key: item number first, else name, any case', () => {
  assert.equal(partKey({ item_number: 'ABC-1', name: 'x' }), 'abc-1');
  assert.equal(partKey({ itemNumber: 'ABC-1' }), 'abc-1');
  assert.equal(partKey({ item_number: null, name: ' Shaker RTF ' }), '~shaker rtf');
  assert.notEqual(partKey({ name: 'abc-1' }), partKey({ item_number: 'abc-1' }));
});

check('item numbers lose spaces, keep dots and dashes', () => {
  assert.equal(cleanItemNumber(' 533.83.097 '), '533.83.097');
  assert.equal(cleanItemNumber('BCSC - 111'), 'BCSC-111');
  assert.equal(cleanItemNumber(''), null);
});

check('prices as typed', () => {
  assert.equal(cleanPrice('$1,234.50'), 1234.5);
  assert.equal(cleanPrice('0.855'), 0.86);
  assert.throws(() => cleanPrice('call'));
  assert.throws(() => cleanPrice('-3'));
});

check('vendor needs a name, email must look like one', () => {
  assert.throws(() => cleanVendor({ name: ' ' }));
  assert.throws(() => cleanVendor({ name: 'A', orderEmail: 'nope' }));
  assert.equal(cleanVendor({ name: ' Cal  Door ', orderEmail: 'a@b.co' }).name, 'Cal Door');
});

check('part kind falls back to other, page must be whole', () => {
  assert.equal(cleanPart({ name: 'x', kind: 'weird' }).kind, 'other');
  assert.throws(() => cleanPart({ name: 'x', page: '2.5' }));
  assert.equal(cleanPart({ name: 'x', page: '12' }).page, 12);
});

check('storage names are safe', () => {
  assert.equal(storageName('2024 Product Catalog (Sept2024).pdf'), '2024_Product_Catalog_Sept2024_.pdf');
  assert.equal(storageName('../../etc/passwd'), 'etc_passwd');
  assert.equal(storageName(''), 'file');
});

check('catalog parts: pictures must stay in the catalog folder', () => {
  const ok = cleanCatalogParts([{ name: 'MP-210', kind: 'door_style', page: 9, imagePath: 'v/f/img/p09-1.jpg' }], 'v/f/img');
  assert.equal(ok[0].image_path, 'v/f/img/p09-1.jpg');
  assert.throws(() => cleanCatalogParts([{ name: 'x', imagePath: 'v/other/img/a.jpg' }], 'v/f/img'));
  assert.throws(() => cleanCatalogParts([{ name: 'x', imagePath: 'v/f/img/../../a.jpg' }], 'v/f/img'));
  assert.throws(() => cleanCatalogParts([], 'v/f/img'));
});

check('price list rows: match, change, add, skip', () => {
  const parts = [
    { id: 'p1', item_number: '533.83.097', name: 'Hinge', status: 'active' },
    { id: 'p2', item_number: null, name: 'Shaker', status: 'active' },
    { id: 'p3', item_number: 'OLD-1', name: 'Gone', status: 'rejected' },
  ];
  const latest = new Map([['p1', { price: 4.5, unit: 'each' }], ['p2', { price: 100, unit: 'each' }]]);
  const m = matchPriceRows([
    { itemNumber: '533.83.097', price: '4.50' },          // same price: matched, unchanged
    { name: 'SHAKER', price: '$110' },                     // matched by name, changed
    { itemNumber: 'NEW-9', description: 'Pull', price: '7' }, // new part
    { itemNumber: 'OLD-1', price: '1' },                   // rejected part: a new one is made
    { itemNumber: 'X', price: 'call us' },                 // skipped
    { itemNumber: 'new-9', price: '8' },                   // listed twice
    { price: '3' },                                        // no number or name
  ], parts, latest);
  assert.deepEqual(m.matched.map((x) => [x.partId, x.changed]), [['p1', false], ['p2', true]]);
  assert.deepEqual(m.added.map((a) => [a.item_number, a.name]), [['NEW-9', 'Pull'], ['OLD-1', 'OLD-1']]);
  assert.deepEqual(m.skipped.map((s) => s.line), [6, 7, 8]);
});

check('prices: admin and bookkeeper only', () => {
  assert.equal(canSeePrices({ isSuperAdmin: true }), true);
  assert.equal(canSeePrices({ isSuperAdmin: false, user: { role: 'bookkeeper' } }), true);
  assert.equal(canSeePrices({ isSuperAdmin: false, user: { role: 'staff' } }), false);
});

check('vendor actions are routed, others are not', () => {
  assert.equal(isVendorAction('vendor-parts'), true);
  assert.equal(isVendorAction('jobs'), false);
});

check('web addresses and names for matching', () => {
  assert.deepEqual(findDomains('See www.caldoor.com and CALDOOR.com/x, plus adobe.com and hafele.com/us'), ['caldoor.com', 'hafele.com']);
  assert.equal(hostOf('https://www.CalDoor.com/doors'), 'caldoor.com');
  assert.equal(nameKey('Häfele America Co.'), 'hafeleamerica');
  assert.equal(nameKey('Cal Door & Drawer'), 'caldoordrawer');
});

check('catalog layout is recognised from its contents', () => {
  assert.equal(guessReader('NEW DOOR STYLES 2024 ECHO WOOD SLAB FRONT SERIES RTF FOIL COLORS'), 'caldoor');
  assert.equal(guessReader('Sliding Door Hardware www.hafele.com/us'), 'hafele');
  assert.equal(guessReader('Top Knobs decorative hardware'), null);
});

check('vendor guess: web address, layout, earlier catalog, name, or a new vendor', () => {
  const vendors = [
    { id: 'cd', name: 'Cal Door & Drawer', website: 'caldoor.com', readers: [] },
    { id: 'hf', name: 'Hafele', website: 'https://www.hafele.com/us', readers: [] },
    { id: 'tk', name: 'Top Knobs', website: null, readers: [] },
  ];
  assert.equal(guessVendor({ domains: ['hafele.com'], text: '' }, vendors).vendorId, 'hf');
  assert.equal(guessVendor({ domains: [], text: 'Echo Wood', reader: 'caldoor' }, vendors).vendorId, 'cd');
  assert.equal(guessVendor({ domains: [], text: '', fileName: 'top-knobs-2025.csv' }, vendors).vendorId, 'tk');
  assert.equal(guessVendor({ domains: [], text: '', reader: 'caldoor' }, [{ id: 'x', name: 'Doors R Us', readers: ['caldoor'] }]).vendorId, 'x');
  assert.deepEqual(guessVendor({ domains: [], text: '', reader: 'caldoor' }, []).newVendor, { name: 'Cal Door & Drawer', website: 'caldoor.com' });
  assert.deepEqual(guessVendor({ domains: ['richelieu.com'], text: '' }, vendors).newVendor, { name: 'Richelieu', website: 'richelieu.com' });
  assert.equal(guessVendor({ domains: [], text: 'nothing here' }, vendors), null);
});

check('review: likely non-parts start unticked, real part names do not', () => {
  assert.equal(nonPartReason('Kitchen with Corner Drawers'), 'a room photo, not a part');
  assert.equal(nonPartReason('Circle Scoop (4”x2”) Black Melamine Bottom'), null);
  for (const n of ['3/4", 1/2"', '3/4”, 3/8”', 'Scalloped with', 'San Simeon RTF, (Large C-Panel) in Mission White (discontinued']) assert.ok(nonPartReason(n), n);
  for (const n of ['MP-36', 'DB-2', 'CNS #21 with MUL-1', 'Echo Wood Rift White Oak, 3 piece with 1/8"x1/8" Square-groove', 'Giovanna-280 Glass Door', 'Shaker RTF (4 Lites)']) assert.equal(nonPartReason(n), null, n);
});

const box = (x0, y0, x1, y1) => ({ x0, y0, x1, y1 });
const txt = (text, x0, x1, top, size = 10) => ({ text, x0, x1, top, size });
const names = (parts) => parts.map((p) => p.name);

check('reader: a caption wider than its picture keeps every word', () => {
  const r = caldoorPageParts([box(241, 636, 363, 759)], [txt('Echo Wood Monterey White Oak', 226, 371, 760)], 612, 792);
  assert.deepEqual(r.map((p) => p.lines), [['Echo Wood Monterey White Oak']]);
});

check('reader: a caption centred under two pictures belongs to both, as one part', () => {
  const r = caldoorPageParts([box(53, 99, 285, 300), box(327, 92, 560, 307)], [txt('Scalloped with Single Lateral Bin', 233, 378, 334)], 612, 792);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].rect, box(53, 92, 560, 307));
});

check('reader: small labels inside a drawing are not captions', () => {
  const r = caldoorPageParts([box(100, 100, 200, 200)], [txt('3/4"', 120, 135, 205, 6.6), txt('1/2"', 150, 165, 205, 6.6)], 612, 792);
  assert.equal(r.length, 0);
});

check('reader: one run holding two captions is split between its pictures', () => {
  const r = caldoorPageParts([box(50, 50, 150, 150), box(170, 50, 270, 150)], [txt('Nevada Durango', 60, 300, 155)], 612, 792);
  assert.deepEqual(r.map((p) => p.lines[0]).sort(), ['Durango', 'Nevada']);
});

check('reader: a door drawn as equal tiles is one picture; different-size neighbours stay apart', () => {
  const tiles = [box(416, 68, 493, 145), box(493, 68, 571, 145), box(416, 145, 493, 222), box(493, 145, 571, 222)];
  assert.deepEqual(joinTiles(tiles, 612, 792), [box(416, 68, 571, 222)]);
  assert.equal(joinTiles([box(0, 0, 100, 100), box(100, 0, 160, 140)], 612, 792).length, 2);
  assert.equal(joinTiles([box(0, 0, 612, 792), box(10, 10, 90, 90), box(90, 10, 170, 90)], 612, 792).length, 2);
});

check('names: wrapped names join, notes and finishes do not', () => {
  const f = (lines, page = 1, kind = 'door_style') => ({ lines, page, kind, rect: box(0, 0, 1, 1) });
  const out = nameParts([
    f(['Echo Wood Qtr Gun', 'Metal Ebony']),
    f(['Tulalip Liberty Glass', 'Natural Maple']),
    f(['Natural Maple', 'Group 2'], 2, 'other'),
    f(['High Gloss', 'Stone Grey'], 3, 'other'),
    f(['CNS #1 with AM-17', 'on rails only']),
    f(['Paper Towel Drawer Box', '( Front & Top View)']),
    f(['Knotty Pine', 'Scoop Option: 6 1/2” x 1 1/2”']),
    f(['Hair Dryer Box', 'Top View'], 4), f(['Hair Dryer Box'], 4),
  ]);
  assert.deepEqual(names(out), ['Echo Wood Qtr Gun Metal Ebony', 'Tulalip Liberty Glass', 'CNS #1 with AM-17', 'Paper Towel Drawer Box', 'Knotty Pine', 'Natural Maple', 'High Gloss Stone Grey', 'Hair Dryer Box']);
});

check('names: same name, different doors kept by page; same door in several foils is one part', () => {
  const f = (lines, page) => ({ lines, page, kind: 'door_style', rect: box(page, 0, page + 1, 1) });
  const out = nameParts([
    f(['Sierra French Lite'], 36), f(['Sierra French Lite'], 37),
    f(['San Marino RTF Glass', 'Shown in Stromboli'], 61), f(['San Marino RTF Glass', 'Shown in Merapi (discontinued foil)'], 62),
    f(['Delaware RTF', '(S-Panel)'], 59), f(['Delaware RTF', '(C-Panel)'], 59),
  ]);
  assert.deepEqual(names(out), ['Sierra French Lite (p. 36)', 'Sierra French Lite (p. 37)', 'Delaware RTF (S-Panel)', 'Delaware RTF (C-Panel)', 'San Marino RTF Glass']);
  assert.match(out.find((p) => p.name === 'San Marino RTF Glass').options, /Also shown in Merapi \(p\. 62\)/);
});

// A Häfele page laid out like Kitchen Solutions p. 8 (LeMans II), cut down: title, block heading, bullets, a table
// with value columns and two finish columns, Supplied With, a photo above, and finish swatches near the table.
check('Häfele reader: one part per item number, named from family, heading, row values and finish column', () => {
  const t = (text, x0, top, size = 8, w = text.length * 4) => ({ text, x0, x1: x0 + w, top, size });
  const words = [
    t('CORNER SPACES', 36, 25, 10), t('LEMANS II', 36, 181, 40, 191),
    t('Shelf Sets', 36, 525), t('> An efficient storage solution', 36, 534), t('> Weight capacity/tray: max. 55 lb', 36, 543),
    t('Capacity', 167, 583, 8, 35), t('maple/', 293, 583, 8, 27), t('white/', 347, 583, 8, 24),
    t('Model', 41, 588, 8, 24), t('Shelf size', 104, 588, 8, 38), t('Swing', 230, 588, 8, 24),
    t('(sq. in.)', 167, 592, 8, 29), t('champagne', 293, 592, 8, 46), t('chrome', 347, 592, 8, 29),
    t('60', 41, 605, 8, 9), t('21"', 104, 605, 8, 12), t('1,057', 167, 605, 8, 20), t('right', 230, 605, 8, 15), t('541.32.460', 293, 605, 8, 40), t('541.32.140', 347, 605, 8, 39),
    t('60', 41, 616, 8, 9), t('21"', 104, 616, 8, 12), t('1,057', 167, 616, 8, 20), t('left', 230, 616, 8, 10), t('541.32.461', 293, 616, 8, 40), t('541.32.141', 347, 616, 8, 39),
    t('Supplied With', 36, 629, 8, 55), t('2 Shelves', 36, 638, 8, 40), t('Note', 36, 647, 8, 20),
  ];
  const boxes = [{ x0: 269, y0: 0, x1: 612, y1: 406 }, { x0: 287, y0: 427, x1: 396, y1: 500 }];
  const r = hafelePageParts(words, boxes, 612, 783);
  const parts = r.blocks.flatMap((b) => b.parts);
  assert.deepEqual(parts.map((p) => p.itemNumber), ['541.32.460', '541.32.140', '541.32.461', '541.32.141']);
  assert.equal(parts[0].name, 'Lemans II Shelf Sets – 60, 21", right, maple/champagne'); // capacity stays out of the name
  assert.equal(parts[3].name, 'Lemans II Shelf Sets – 60, 21", left, white/chrome');
  assert.match(parts[0].options, /Capacity \(sq\. in\.\): 1,057/);
  assert.match(parts[0].options, /Supplied with: 2 Shelves$/); // stops at the Note
  assert.equal(parts[0].category, 'Corner Spaces');
  assert.match(parts[0].description, /^An efficient storage solution\nWeight capacity/);
  assert.deepEqual(r.blocks[0].rect, { x0: 269, y0: 0, x1: 612, y1: 406 }); // the product photo, not a finish swatch
  // The next page carries the family and section over.
  const next = hafelePageParts([t('Frames', 36, 100), t('Finish', 41, 120, 8, 24), t('Item No.', 230, 120, 8, 33), t('silver', 41, 131, 8, 24), t('541.06.901', 230, 131, 8, 40)], [], 612, 783, { family: r.family, section: r.section });
  const p2 = next.blocks[0].parts[0];
  assert.equal(p2.name, 'Lemans II Frames – silver'); // "Item No." is not a finish
  assert.equal(p2.category, 'Corner Spaces');
});

check('Häfele reader: a starred item number (footnote) is read without the star', () => {
  const t = (text, x0, top, w = text.length * 4) => ({ text, x0, x1: x0 + w, top, size: 8 });
  const r = hafelePageParts([t('Post Kits', 36, 100), t('Finish', 41, 120), t('Item No.', 230, 120), t('anthracite', 41, 131), t('543.34.944*', 230, 131)], [], 612, 783, { family: 'LEMANS II', section: 'CORNER SPACES' });
  const p = r.blocks[0].parts[0];
  assert.equal(p.itemNumber, '543.34.944');
  assert.equal(p.name, 'Lemans II Post Kits – anthracite');
  assert.match(p.options, /Marked \* in the catalog/);
});

// Laid out like the Docking Drawer pages (Furniture & Cabinetry Hardware p. 388): one product heading under the running
// head, the section repeated down the page edge, two tables side by side, and a sales sentence that is not a name.
check('Häfele reader: page-wide product heading, not the section or a sentence', () => {
  const t = (text, x0, top, size = 8, w = text.length * 4) => ({ text, x0, x1: x0 + w, top, size });
  const words = [
    t('Office Organization', 54, 16, 13, 107), t('Power and Charging', 54, 30, 13, 128),
    t('Docking Drawer Blade 15 Amp Series', 59, 67, 9, 165),
    t('Airbnb properties, senior care facilities, teen bathrooms, etc.', 59, 250, 8, 240),
    t('> With 2 x USB-C ports', 59, 264), t('> With 2 x 15A AC outlets', 315, 264),
    t('Finish', 315, 298, 8, 23), t('Model', 455, 298, 8, 24), t('Item No.', 509, 298, 8, 33),
    t('black', 315, 310, 8, 18), t('1514-110B', 455, 310, 8, 39), t('822.53.359', 509, 310, 8, 40),
    t('Finish', 59, 316, 8, 23), t('Model', 198, 316, 8, 24), t('Item No.', 252, 316, 8, 33),
    t('black', 59, 328, 8, 18), t('1514-180B', 198, 328, 8, 39), t('822.53.473', 252, 328, 8, 40),
    t('Office Organization', 44, 337, 13, 107),
  ];
  const r = hafelePageParts(words, [], 612, 783);
  const names = Object.fromEntries(r.blocks.flatMap((b) => b.parts).map((p) => [p.itemNumber, p.name]));
  assert.equal(names['822.53.359'], 'Docking Drawer Blade 15 Amp Series – black, 1514-110B');
  assert.equal(names['822.53.473'], 'Docking Drawer Blade 15 Amp Series – black, 1514-180B');
});

check('Häfele reader: the index at the back (dot leaders and page numbers) is skipped', () => {
  const t = (text, x0, top) => ({ text, x0, x1: x0 + text.length * 4, top, size: 8 });
  const words = [];
  for (let i = 0; i < 10; i++) words.push(t(`541.32.4${i}0`, 36, 100 + i * 12), t('. . . . . . . . .', 80, 100 + i * 12), t('8', 140, 100 + i * 12));
  const r = hafelePageParts(words, [], 612, 783);
  assert.equal(r.index, true);
  assert.equal(r.blocks.length, 0);
});

check('Häfele catalogs are told apart from Cal Door ones', () => {
  assert.equal(guessReader('KITCHEN SOLUTIONS 2026 www.hafele.com'), 'hafele');
  assert.equal(guessReader('Echo Wood caldoor.com'), 'caldoor');
});

if (failed) { console.log(`${failed} FAILED`); process.exit(1); } else console.log('ALL PASSED');
