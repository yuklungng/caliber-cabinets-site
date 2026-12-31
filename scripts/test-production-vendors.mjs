// Checks the vendor parts rules on made-up rows. Run: node scripts/test-production-vendors.mjs
import assert from 'node:assert/strict';
import { cleanCatalogParts, cleanItemNumber, cleanPart, cleanPrice, cleanVendor, matchPriceRows, partKey, storageName } from '../api/_lib/productionVendors.js';
import { canSeePrices, isVendorAction } from '../api/_lib/productionVendorsApi.js';
import { nonPartReason } from '../src/components/production/reviewHints.js';
import { caldoorPageParts, joinTiles, nameParts } from '../src/components/production/catalogReader.js';
import { hafelePageParts } from '../src/components/production/hafeleReader.js';
import { chapterOf, isOpening, pictureFor, revashelfChapters, revashelfPage } from '../src/components/production/revashelfReader.js';
import { saliceGuide, saliceLoad, salicePage } from '../src/components/production/saliceReader.js';
import { grassPage, grassTitle } from '../src/components/production/grassReader.js';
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
  assert.equal(nonPartReason('Vanity Pullout Ironing Board', 'XIB-20CR'), null); // a numbered part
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

// A made-up page laid out like a Rev-A-Shelf guide page: a section tab printed sideways over the table's first heading,
// a title, wrapped and two-line cells, a second title in the same table, and pictures with their numbers under them.
const rasPage = () => {
  const t = (text, x0, top, size = 6, w = text.length * size * 0.5) => ({ text, x0, x1: x0 + w, top, size });
  return [
    { ...t('Lazy Susan', 23, 602, 9), turned: true },
    t('4XY Series', 75, 18, 20), t('4XY-WN-15-1', 296, 370, 7), t('4XY-30-1', 506, 300, 5),
    t('Widget Pullout w/ Rev-A-Motion', 39, 588, 7), t('®', 146, 589, 4), t('Soft-Close', 152, 588, 7),
    t('PRODUCT', 39, 602, 5.5), t('DESCRIPTION', 90, 602, 5.5), t('DIMS', 160, 602, 5.5), t('MCO', 377, 602, 5.5), t('CAB', 440, 602, 5.5), t('FINISH', 477, 602, 5.5), t('SLP', 522, 602, 5.5),
    t('4XY-15-1', 39, 615), t('Widget', 90, 615), t('12” W x 20” D x 19”', 160, 615), t('H', 160, 622), t('FF: 12-1/2”', 377, 611), t('FL: 12”', 377, 618), t('B15', 440, 615), t('Maple', 477, 615), t('$101.99', 522, 615),
    t('4XY-18-**', 39, 633), t('Widget', 90, 633), t('15” W x 20” D', 160, 633), t('B18', 440, 633), t('Maple', 477, 633), t('$111.99', 522, 633),
    t('Accessories', 39, 646, 7),
    t('4XY-PEG-1', 39, 659), t('(4) Pegs', 90, 659), t('Maple', 477, 659), t('$9.99', 522, 659),
    t('** Insert “MP” for Maple', 60, 690, 9),
  ];
};
const rasBoxes = [{ x0: 169, y0: 60, x1: 529, y1: 290 }, { x0: 248, y0: 310, x1: 398, y1: 366 }];

check('Rev-A-Shelf reader: rows, wrapped cells, a second title, and no list price', () => {
  const r = revashelfPage(rasPage(), rasBoxes, 612, 783);
  assert.deepEqual(r.parts.map((p) => p.itemNumber), ['4XY-15-1', '4XY-18-**', '4XY-PEG-1']);
  assert.equal(r.parts[0].name, 'Widget Pullout w/ Rev-A-Motion® Soft-Close – Widget, Maple');
  assert.equal(r.parts[0].options, 'Size: 12” W x 20” D x 19” H\nSmallest opening: FF: 12-1/2” FL: 12”\nCabinet: B15\nFinish: Maple');
  assert.match(r.parts[1].options, /Insert “MP” for Maple$/);
  assert.equal(r.parts[2].name, 'Accessories – (4) Pegs, Maple');
  assert.ok(!JSON.stringify(r).includes('$')); // prices are for the admin and bookkeeper only
  assert.equal(r.prices.length, 3); // and these are painted over in the page picture
});

check('Rev-A-Shelf reader: a picture by its own number, by another size, by its series, or none', () => {
  const pics = revashelfPage(rasPage(), rasBoxes, 612, 783).captions.map((c) => ({ ...c, page: 10 }));
  const pic = (itemNumber, page = 10, name = '') => pictureFor({ itemNumber, page, name }, pics);
  assert.deepEqual(pics.map((c) => c.code), ['4XY-WN-15-1', '4XY-30-1', '4XY']);
  assert.equal(pic('4XY-30-1').rect.y1, 290);
  assert.equal(pic('4XY-15-1').code, '4XY-30-1'); // another size
  assert.equal(pic('4XY-TALL-1').code, '4XY'); // the series' main photo
  assert.equal(pic('4XY-PEG-1', 10, 'Accessories – (4) Pegs'), null); // a spare part is not the product in the photo
  assert.equal(pic('4XYZ-15-1'), null); // another product whose number starts the same
  assert.equal(pic('4XY-15-1', 40), null); // far away in the guide
  // A single bin never stands in for a double, and sizes after a bare prefix say too little.
  const bins = [{ code: '4QQ-15DM-1', page: 5 }, { code: '4QQ-24DM-2', page: 5 }, { code: 'ZZ-34-91', page: 5 }];
  assert.equal(pictureFor({ itemNumber: '4QQ-18DM-2', page: 5 }, bins).code, '4QQ-24DM-2');
  assert.equal(pictureFor({ itemNumber: 'ZZ-24-04-5', page: 5 }, bins), null);
  assert.equal(pictureFor({ itemNumber: '4QT-18DM2', page: 5 }, [{ code: '4QT-12DM1', page: 5 }]), null);
});

check('Rev-A-Shelf reader: names in one picture, a size chart beside it, and the nearer name', () => {
  const t = (text, x0, top, size = 7) => ({ text, x0, x1: x0 + text.length * 3, top, size });
  const r = revashelfPage([
    t('4XY-A-1', 90, 205), t('4XY-B-1', 290, 205), // two products side by side in one picture
    t('4XY-C-1', 190, 262), // its own picture is below; the one above belongs to the names nearer to it
    t('PRODUCT #', 372, 300), t('4XY-D-5', 372, 314, 6), t('4XY-D-8', 372, 326, 6),
  ], [{ x0: 40, y0: 60, x1: 360, y1: 200 }, { x0: 150, y0: 270, x1: 360, y1: 400 }], 612, 783);
  assert.deepEqual(r.captions.map((c) => [c.code, Math.round(c.rect.x0), Math.round(c.rect.x1)]), [['4XY-A-1', 40, 201], ['4XY-B-1', 201, 360], ['4XY-C-1', 150, 360]]);
});

check('Rev-A-Shelf reader: priced lines without a table, two products on one line, and no cabinet sizes', () => {
  const t = (text, x0, top, size = 6) => ({ text, x0, x1: x0 + text.length * 3, top, size });
  const r = revashelfPage([
    t('Hood Chimney 30”', 280, 285, 8), t('ZCH30MUF1', 280, 310), t('$250.99', 364, 310), t('ZCHT30MUF1', 401, 310), t('$277.99', 478, 310), t('Maple', 510, 310),
    t('L-XY72-SC-1', 60, 400, 8), t('72”', 158, 400, 8), t('Square Extrusion', 304, 400, 8), t('SB42', 400, 400, 8), t('$32.99', 514, 400, 8),
  ], [], 612, 783);
  assert.deepEqual(r.parts.map((p) => [p.itemNumber, p.name]), [
    ['ZCH30MUF1', 'Hood Chimney 30” – Maple'], ['ZCHT30MUF1', 'Hood Chimney 30” – Maple'], ['L-XY72-SC-1', '72” Square Extrusion SB42'],
  ]);
});

check('Rev-A-Shelf reader: chapters from the contents page, and the index is skipped', () => {
  const t = (text, x0, top) => ({ text, x0, x1: x0 + text.length * 4, top, size: 9 });
  const rows = [['New Products', 6], ['Waste Solutions', 66], ['Sink Solutions', 112], ['Hoods', 380], ['Index', 436], ['Homes for Our Troops', 453]];
  const ch = revashelfChapters(rows.flatMap(([n, p], i) => [t(n, 100, 100 + i * 20), t('.'.repeat(20), 190, 100 + i * 20), t(String(p), 275, 100 + i * 20)]));
  assert.equal(chapterOf(ch, 87), 'Waste Solutions');
  assert.equal(chapterOf(ch, 440), 'Hoods'); // the index is not where the contents page says
  assert.equal(isOpening(chapterOf(ch, 7)), true);
  const index = []; for (let i = 0; i < 20; i++) index.push(t(`4XY-${i}-1`, 40, 50 + i * 12), t('......... 87', 90, 50 + i * 12));
  assert.deepEqual(revashelfPage(index, [], 612, 783), { index: true, parts: [], captions: [], prices: [] });
});

// Grass: made-up rows laid out like its tables. w(text, x0, x1, top, size)
const w = (text, x0, x1, top, size = 8) => ({ text, x0, x1, top, size });
const slidePage = [
  w('Dynapro 77, Full Extension Slide, 2D', 23, 298, 21, 16), w('For testing', 23, 200, 45, 15),
  w('Dynapro 77 Slides, 100 lb (45 kg)', 27, 200, 230),
  w('Drawer Length', 162, 210, 253), w('Nominal Length', 218, 270, 253), w('Item No.', 450, 478, 253), w('PU', 524, 534, 253),
  w('533 (21', 162, 185, 266), w('"', 185, 188, 266), w(')', 188, 190, 266), w('551 (21 11/16")', 218, 263, 266),
  w('F130', 450, 467, 266), w('999', 467, 479, 266), w('013', 479, 492, 266), w('604', 492, 503, 266), w('5', 527, 531, 266),
  w('457 (18") LH', 162, 200, 280), w('F130', 450, 466, 280), w('999', 466, 477, 280), w('014', 477, 490, 280), w('204U', 489, 505, 280), w('364', 524, 534, 280),
  w('14', 23, 31, 768),
];
const rect = (x0, y0, x1, y1) => ({ x0, y0, x1, y1 });

check('Grass: a slide table, with split numbers and the page number not taken for a badge', () => {
  const [a, b, ...rest] = grassPage(slidePage, [rect(21, 84, 186, 212), rect(39, 246, 144, 330)], grassTitle(slidePage));
  assert.equal(rest.length, 0);
  assert.equal(a.itemNumber, 'F130999013604');
  assert.equal(a.name, 'Dynapro 77, Full Extension Slide, 2D – 21"');
  assert.equal(a.options, 'Drawer Length: 533 (21")\nNominal Length: 551 (21 11/16")\nPack: 5');
  assert.deepEqual(a.rect, rect(39, 246, 144, 330));
  assert.equal(b.itemNumber, 'F130999014204U');
  assert.equal(b.name, 'Dynapro 77, Full Extension Slide, 2D – 18", left');
});

check('Grass: numbered pictures, two number columns, and the product line from the page before', () => {
  const page = [
    w('Front Locking Devices and Accessories', 23, 298, 21, 16), w('Front Locking Devices', 27, 201, 85),
    w('Description', 162, 199, 102), w('Non-flanged Item No. (a)', 339, 418, 102), w('Flanged Item No. (b)', 427, 493, 102), w('PU', 525, 535, 102),
    w('1a', 23, 33, 107), w('1b', 23, 33, 175), w('2', 25, 31, 237),
    w('1', 153, 157, 128), w('Locking device, left*', 162, 293, 128), w('99901-12', 339, 367, 128), w('99902-12', 427, 456, 128), w('200', 524, 536, 128),
    w('Locking device, right', 162, 293, 143), w('99903-12', 339, 367, 143), w('-', 440, 442, 143), w('200', 524, 536, 143),
    w('2', 153, 157, 190), w('Tilt adapter', 162, 247, 190), w('F134', 427, 443, 190), w('999888777', 443, 480, 190), w('200', 524, 536, 190),
  ];
  const r = grassPage(page, [rect(20, 96, 117, 160), rect(19, 163, 114, 230), rect(18, 240, 60, 300), rect(62, 243, 110, 303)], grassTitle(page, grassTitle(slidePage)));
  assert.deepEqual(r.map((p) => [p.itemNumber, p.name]), [
    ['99901-12', 'Locking device, left'], ['99902-12', 'Locking device, left, flanged'], ['99903-12', 'Locking device, right'],
    ['F134999888777', 'Tilt adapter – Dynapro'],
  ]);
  assert.deepEqual(r.map((p) => p.rect.y0), [96, 163, 96, 240]);
  assert.equal(r[3].rect.x1, 110); // two pictures side by side
});

check('Grass: two tables side by side, and two pack sizes of one product', () => {
  const page = [
    w('Sensomatic', 23, 111, 21, 16),
    w('2', 29, 34, 353), w('Test Cable', 46, 187, 353), w('3', 299, 304, 353), w('Test Connector', 316, 375, 353),
    w('Length', 112, 135, 376), w('Item No.', 184, 211, 376), w('PU', 261, 270, 376), w('Item No.', 454, 481, 376), w('PU', 531, 540, 376),
    w('750mm', 112, 135, 389), w('F121999285207', 184, 237, 389), w('10', 261, 269, 389),
    w('Test connector', 382, 432, 389), w('99911-01', 454, 507, 389), w('1', 531, 539, 389),
    w('Test connector', 382, 432, 403), w('99911-02', 454, 507, 403), w('50', 531, 539, 403),
  ];
  const r = grassPage(page, [rect(21, 365, 102, 449), rect(291, 370, 377, 444)], grassTitle(page));
  assert.deepEqual(r.map((p) => [p.itemNumber, p.name, p.rect.x0]), [
    ['F121999285207', 'Test Cable, 750mm – Sensomatic', 21],
    ['99911-01', 'Test connector, pack of 1', 291], ['99911-02', 'Test connector, pack of 50', 291],
  ]);
});

check('a vendor name counts only as whole words', () => {
  const vendors = [{ id: 'g', name: 'Grass' }, { id: 't', name: 'Topknobs' }];
  assert.equal(guessVendor({ text: 'Bisagras serie M' }, vendors), null);
  assert.equal(guessVendor({ text: 'Top Knobs 2026' }, vendors).vendorId, 't');
  for (const fileName of ['Grass_slides.pdf', 'Grass2024.pdf', '2026Grass.csv', 'GrassCatalog.pdf', 'GRASS2026.csv']) assert.equal(guessVendor({ fileName }, vendors)?.vendorId, 'g', fileName);
  for (const fileName of ['TopKnobs2026.pdf', 'top-knobs.pdf', 'Topknobs.csv']) assert.equal(guessVendor({ fileName }, vendors)?.vendorId, 't', fileName);
  assert.equal(guessVendor({ fileName: 'Bisagras serie M.pdf' }, vendors), null);
});

check('Salice: what a guide number says', () => {
  assert.deepEqual(saliceGuide('G7U9P999CXF2'), { kind: 'Progressa+ slide, push to open, for 3/4" sides', short: true, box: '2 pairs' });
  assert.equal(saliceGuide('G5U6S999XXF6').kind, 'Progressa slide, soft close, for 5/8" sides');
  assert.equal(saliceGuide('G7E6Q999XXF6').kind, 'Progressa+ Shelf slide, push to open');
  assert.equal(saliceGuide('A7955/999 CP6').kind, 'Futura Smove slide, soft close, for 3/4" sides');
  assert.equal(saliceGuide('A1234/999 CP6'), null);
  assert.equal(saliceLoad([w('- 99 Lbs Static load capacity', 40, 200, 100)]), '99 lb static');
  assert.equal(saliceLoad([w('- Load capacity: 98 lbs static/76 lbs dynamic.', 40, 200, 100)]), '98 lb static, 76 lb dynamic');
});

check('Salice: guide tables, with hidden text on top of a row and an empty cell', () => {
  const page = [
    w('MINIMUM INSIDE', 305, 371, 364), w('MAXIMUM INSIDE', 474, 542, 364), w('MINIMUM INSIDE', 229, 294, 368), w('METAL SOCKET', 309, 367, 380), w('PLASTIC SOCKET', 385, 450, 380), w('METAL/PLASTIC SOCKET', 461, 555, 380),
    w('G5U6S998XXF6', 51, 115, 393), w('998 mm (39”)', 127, 178, 393), w('900 mm', 188, 218, 393), w('901 mm', 247, 276, 393), w('902 mm', 323, 353, 393), w('903 mm', 402, 432, 393), w('904 mm', 493, 523, 393),
    w('G5U6S999XXF6', 51, 115, 407), w('999 mm (40”)', 127, 178, 407), w('RUNNER LENGTH', 189, 253, 409), w('910 mm', 188, 218, 407), w('912 mm', 323, 353, 407), w('914 mm', 493, 523, 407),
    w('G5U6S999CXF6', 61, 125, 720), w('999 mm (40”)', 150, 200, 720), w('920 mm', 250, 280, 720), w('921 mm', 400, 430, 720),
  ];
  const photos = [rect(41, 59, 264, 208), rect(42, 463, 264, 596), rect(337, 118, 381, 163)];
  const [a, b, c, ...rest] = salicePage(page, photos, '99 lb static');
  assert.equal(rest.length, 0);
  assert.equal(a.name, 'Progressa slide, soft close, for 5/8" sides – 39"');
  assert.equal(a.options, 'Drawer length: 998 mm (39”)\nRunner length: 900 mm\nMin inside cabinet depth: 901 mm\nMin inside cabinet depth, metal socket: 902 mm\nMin inside cabinet depth, plastic socket: 903 mm\nMax inside cabinet depth, with socket: 904 mm\nLoad: 99 lb static\nLoad with rear sockets: up to 75 lb\nBox: 6 pairs');
  assert.equal(b.options, 'Drawer length: 999 mm (40”)\nRunner length: 910 mm\nMin inside cabinet depth, metal socket: 912 mm\nMax inside cabinet depth, with socket: 914 mm\nLoad: 99 lb static\nLoad with rear sockets: up to 75 lb\nBox: 6 pairs');
  assert.equal(c.name, 'Progressa slide, soft close, for 5/8" sides – 40", short cabinet member');
  assert.deepEqual([a, b, c].map((p) => p.rect.y0), [59, 59, 463]);
  // The packaging list has no sizes, so nothing is taken from it.
  assert.deepEqual(salicePage([w('G5U6S999XXF6', 88, 150, 558), w('999 mm', 250, 280, 558), w('6 prs', 380, 400, 558)], [], null), []);
});

check('Salice: accessories take the photo beside or under their number, not a drawing or a mention', () => {
  const left = salicePage([w('AGSK7C5B', 411, 460, 82, 10)], [rect(42, 101, 210, 209), rect(248, 110, 276, 173)]);
  assert.deepEqual(left.map((p) => [p.itemNumber, p.rect.x0]), [['AGSK7C5B', 42]]);
  const right = salicePage([w('V136X114I', 52, 100, 304, 10)], [rect(54, 327, 83, 367), rect(129, 304, 332, 433), rect(45, 683, 332, 756)]);
  assert.equal(right[0].rect.x0, 129);
  const under = salicePage([w('Clip part number: A750.010', 315, 420, 250)], [rect(122, 322, 338, 541), rect(315, 501, 571, 650), rect(314, 337, 571, 500)]);
  assert.equal(under[0].rect.x0, 314);
  assert.deepEqual(salicePage([w('A750.010', 199, 230, 297, 10)], [rect(198, 311, 302, 372)]), []);
  // Locking devices: the right and the left one together.
  const pair = salicePage([w('AFCGXX3B', 272, 313, 99)], [rect(272, 118, 316, 162), rect(272, 164, 316, 208), rect(337, 118, 381, 163)]);
  assert.deepEqual(pair[0].rect, rect(272, 118, 316, 208));
});

check('Häfele catalogs are told apart from Cal Door ones', () => {
  assert.equal(guessReader('KITCHEN SOLUTIONS 2026 www.hafele.com'), 'hafele');
  assert.equal(guessReader('Echo Wood caldoor.com'), 'caldoor');
  assert.equal(guessReader('our core Rev-A-Shelf ® product lines'), 'revashelf');
  assert.equal(guessReader('SLIDE SYSTEM www.grassusa.com'), 'grass');
  assert.equal(guessReader('Top Knobs 2026 catalog'), null);
  assert.equal(guessReader('SALICE | FUTURA | usa'), 'salice');
  assert.equal(guessReader('Progressa Technical information SALICE AMERICA INC.'), 'salice');
  assert.equal(guessReader('SALICE | KITCHEN SPACE ORGANIZERS - usa'), null); // only its drawer guide catalogs
});

if (failed) { console.log(`${failed} FAILED`); process.exit(1); } else console.log('ALL PASSED');
