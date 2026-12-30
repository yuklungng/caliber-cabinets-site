// Checks the pure parts of the phone capture (quantity rules, job number, catalog matching, save checks).
// Run: node scripts/test-production-capture.mjs
// Add --read <photo> to also run the OCR models on one photo and print what they read (needs the models in api/_lib/ocr/models).
import assert from 'node:assert/strict';
import { acceptLikelyRetry, acceptRetry, findJobLine, fixPartNumbers, gapQty, guessVendor, guideKey, jobNumberOf, modelCodes, junkReason, likelyQty, matchPart, parseQty, splitPart, vendorKey } from '../api/_lib/ocr/rules.js';
import { cleanNewPart, cleanSaveLines, orderJobsForPicker } from '../api/_lib/productionCapture.js';

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
};

check('clear quantities: "N)" and "(N)"', () => {
  assert.deepEqual(parseQty('18) 21" Grass Guides'), { qty: 18, rest: '21" Grass Guides' });
  assert.deepEqual(parseQty('(6) 24" Grass Guides'), { qty: 6, rest: '24" Grass Guides' });
  assert.deepEqual(parseQty('7)21" Grass'), { qty: 7, rest: '21" Grass' });
  assert.equal(parseQty('1b) 21" Grass Guides'), null);
  assert.equal(parseQty('1234) too long'), null);
});

check('likely quantities follow the migration repairs, never guess a trailing 2', () => {
  assert.equal(likelyQty('3.) 21" Guides').qty, 3);
  assert.equal(likelyQty('D 21" Guides').qty, 1);
  assert.deepEqual(likelyQty('1518" Grass Guides'), { qty: 15, rest: '18" Grass Guides', why: 'split size' });
  assert.equal(likelyQty('2448-BCSC-9C pullout').qty, 2);
  assert.equal(likelyQty('12 18" Guides'), null); // 1) or 12)? left for Mike
  assert.equal(likelyQty('6 Hinges').qty, 6);
  assert.equal(likelyQty('Hinges'), null);
});

check('retry accepted only when the text after the quantity matches', () => {
  assert.deepEqual(acceptRetry('1 21" Grass Guides', '1) 21" Gr'), { qty: 1, rest: '21" Grass Guides' });
  assert.equal(acceptRetry('1b 21" Grass Guides', '1) 21" Gr'), null); // tested rule: a stray letter after the number blocks it
  assert.equal(acceptRetry('1b 21" Grass Guides', '4) Hinges'), null);
  assert.equal(acceptRetry('1b 21" Grass Guides', 'no quantity'), null);
});

check('job number from the first line', () => {
  assert.equal(jobNumberOf('#6340-Piekarczyk'), '6340');
  assert.equal(jobNumberOf('6291 Smith'), '6291');
  assert.equal(jobNumberOf('ESTRADA MAIN HOUSE'), null);
  assert.equal(jobNumberOf('# 12345 x'), '12345');
  assert.equal(jobNumberOf('#634012'), null);
});

const parts = [
  { id: 'a', item_number: '4WCT-3', name: 'Cutlery Tray', vendor_id: 'v' },
  { id: 'b', item_number: '448-BCSC-9C', name: 'Base Pullout', vendor_id: 'v' },
  { id: 'c', item_number: null, name: 'Grass Guides 21"', vendor_id: 'v' },
  { id: 'd', item_number: null, name: 'Grass Guides 24"', vendor_id: 'v' },
  { id: 'e', item_number: 'AB', name: 'Hinge', vendor_id: 'v' },
];

check('Accuride slides match by model, length and push to open, only when no Grass or Salice brand is on the line', () => {
  const acc = [
    { id: 's18', item_number: null, name: '18" Accuride 3832 slides', vendor_id: 'a' },
    { id: 's24', item_number: null, name: '24" Accuride 3832 slides', vendor_id: 'a' },
    { id: 'p24', item_number: null, name: '24" Accuride 3832 slides, push to open', vendor_id: 'a' },
  ];
  assert.deepEqual(matchPart('18" 3832 Accunde guides', acc), { partId: 's18', how: 'guide' });
  assert.deepEqual(matchPart('24" 3832 PUSH TO OPEN GUIDE', acc), { partId: 'p24', how: 'guide' });
  assert.deepEqual(matchPart('24" 3832 Accurnde', acc), { partId: 's24', how: 'guide' });
  assert.equal(matchPart('14" Accuride Guides', acc), null); // no model: flagged
  assert.equal(guideKey('22 3832 Acturide quides (stock 3pr)'), 'accuride3832|22|std');
  assert.equal(guideKey('21" Huy Dufy Grass Guides'), 'grass|21|hd');
  assert.equal(guideKey('21" Huy Duty Grass Guides 1018" 3832 Aceunde'), 'grass|21|hd');
});

check('catalog match by a maker\'s model code in the part details', () => {
  const dd = [
    { id: 'm1', item_number: '822.53.477', name: 'AC outlets – white, 1514-238W', options: 'Finish: white\nModel: 1514-238W', vendor_id: 'h' },
    { id: 'm2', item_number: '822.53.476', name: 'AC outlets – black, 1514-238B', options: 'Finish: black\nModel: 1514-238B', vendor_id: 'h' },
    { id: 'm3', item_number: '541.32.460', name: 'Shelf Sets – 60', options: 'Model: 60', vendor_id: 'h' },
  ];
  assert.deepEqual(modelCodes('Finish: white\nModel: 1514-238W'), ['1514238w']);
  assert.deepEqual(modelCodes('Model: 60'), []); // too short to trust
  assert.deepEqual(matchPart('1) 1514-238W Docket Drawer', dd), { partId: 'm1', how: 'model' });
  assert.deepEqual(matchPart('822.53.476 drawer outlet', dd), { partId: 'm2', how: 'item_number' });
  assert.equal(matchPart('60 lazy susan', dd), null);
});

check('a number with look-alike letters, or a colour code where the catalog has stars, finds its part', () => {
  const ras = [
    { id: 'spice', item_number: '4SDI-24', name: 'Spice insert' }, { id: 'pull5', item_number: '448-BCSC-5C', name: 'Pullout' },
    { id: 'short', item_number: '448-BC-5C', name: 'Old pullout' }, { id: 'shelf', item_number: '5373-10-**', name: 'Pantry' },
    { id: 'round', item_number: '3471-24-**-52', name: 'Round shelf' }, { id: 'bin', item_number: '563-32', name: 'Bin' },
  ];
  assert.equal(matchPart('1) 4SD1-24 spice insert', ras).partId, 'spice');
  assert.equal(matchPart('2)448-BCSC-SC pullout', ras).partId, 'pull5');
  assert.equal(matchPart('448-BCSC-11S pullout', ras), null); // not 448-BC-5C from inside it
  assert.equal(matchPart('1) 5373-10MP pantry', ras).partId, 'shelf');
  assert.equal(matchPart('3471-24-11-52', ras).partId, 'round');
  assert.equal(matchPart('3471-24-52', ras).partId, 'round');
  assert.equal(matchPart('356.33.215 hinge', ras), null); // 563-32 is not in it
  assert.equal(matchPart('4) 563-32 bins', ras).partId, 'bin');
  assert.equal(matchPart('2.563-32 bins', ras).partId, 'bin');
  for (const x of ['563 - 32 bins', '563–32 bins', '563-32x2']) assert.equal(matchPart(x, ras).partId, 'bin', x);
  assert.equal(matchPart('5373 - 10 - MP', ras).partId, 'shelf');
  const letters = [...ras, { id: 'binC', item_number: '563-32C', name: 'Holder' }, { id: 'kit', item_number: 'CKIT', name: 'Tools' }];
  assert.equal(matchPart('(2) 563-32 clear bins', letters).partId, 'bin');
  assert.equal(matchPart('563-32 C', letters).partId, 'binC');
  assert.equal(matchPart('magnetic kit for doors', letters), null);
  assert.equal(matchPart('448-BCSC pullout', ras), null); // the size is missing: a person picks
  const more = [{ id: 'cut', item_number: 'UT-15*-20', name: 'Tray' }, { id: 'left', item_number: '5371-15-**-L', name: 'Corner' },
    { id: 'right', item_number: '5371-15-**-R', name: 'Corner' }, { id: 'ft', item_number: null, name: '5 ft' }];
  assert.equal(matchPart('doors cut 15 x 20 x 3/4', more), null);
  assert.equal(matchPart('5371-15 gray left', more), null);
  assert.equal(matchPart('5371-15-GR-L', more).partId, 'left');
  assert.equal(matchPart('rail 5 ft', more), null);
});

check('catalog match: item number first, then all name words, single winner only', () => {
  assert.deepEqual(matchPart('4WCT-3 CUTLERY TRAYS', parts), { partId: 'a', how: 'item_number' });
  assert.deepEqual(matchPart('448 BCSC 9C pullout organizer', parts), { partId: 'b', how: 'item_number' });
  assert.deepEqual(matchPart('21" GRASS Guides (stock)', parts), { partId: 'c', how: 'guide' });
  assert.equal(matchPart('Grass Guides', parts), null); // which size? flagged
  assert.equal(matchPart('AB hinge plate', parts), null); // 2-character item numbers are too loose to trust; one-word names too
  assert.equal(matchPart('', parts), null);
});

check('save checks', () => {
  const ok = cleanSaveLines([{ qty: '4', text: '  21" Grass   Guides ', raw: '4) 21" Grass Guides' }, { qty: '', text: 'Hinges', partId: null }]);
  assert.deepEqual(ok[0], { qty: 4, text: '21" Grass Guides', raw: '4) 21" Grass Guides', partId: null, how: null });
  assert.equal(ok[1].qty, null);
  const id = '00000000-0000-4000-8000-000000000000';
  assert.equal(cleanSaveLines([{ qty: 1, text: 'x', partId: id, how: 'name' }])[0].how, 'name');
  assert.equal(cleanSaveLines([{ qty: 1, text: 'x', partId: id, how: 'bogus' }])[0].how, 'manual');
  assert.throws(() => cleanSaveLines([]), /no lines/);
  assert.throws(() => cleanSaveLines([{ qty: 1000, text: 'x' }]), /0 to 999/);
  assert.throws(() => cleanSaveLines([{ qty: 1.5, text: 'x' }]), /whole number/);
  assert.throws(() => cleanSaveLines([{ qty: 1, text: '   ' }]), /no text/);
  assert.throws(() => cleanSaveLines([{ qty: 1, text: 'x'.repeat(301) }]), /too long/);
  assert.throws(() => cleanSaveLines([{ qty: 1, text: 'x', partId: 'nope' }]), /invalid/);
  assert.throws(() => cleanSaveLines(Array.from({ length: 201 }, () => ({ text: 'x' }))), /up to 200/);
});

check('re-read of a line that starts at the part: "D" before it is a likely 1, a stray mark in front is skipped', () => {
  assert.deepEqual(acceptLikelyRetry('4WCBM-15DM-1 1Bin Trash', 'D4WCBM-15'), { qty: 1, rest: '4WCBM-15DM-1 1Bin Trash', why: 'D as 1)' });
  assert.deepEqual(acceptLikelyRetry('448-BCSC-5C pullout', 'TD448-BCSC'), { qty: 1, rest: '448-BCSC-5C pullout', why: 'D as 1)' });
  assert.equal(acceptLikelyRetry('448-BCSC-5C pullout', 'D 4WCBM'), null); // a different line
  assert.equal(acceptLikelyRetry('448-BCSC-5C pullout', '448-BCSC'), null);
  assert.deepEqual(acceptRetry('448-BCSC-11C Pullout', '1) 448-BCSC-110'), { qty: 1, rest: '448-BCSC-11C Pullout' });
});

check('a quantity read on its own left of a line', () => {
  assert.equal(gapQty('D'), 1);
  assert.equal(gapQty('1)'), 1);
  assert.equal(gapQty('(12)'), 12);
  assert.equal(gapQty(' 3 ) '), 3);
  assert.equal(gapQty('1'), null); // a bare stroke is not trusted
  assert.equal(gapQty('I'), null);
  assert.equal(gapQty(''), null);
  assert.equal(gapQty('ab'), null);
});

check('look-alike letters inside number part numbers', () => {
  assert.equal(fixPartNumbers('541.0b.158 Revo shelf'), '541.06.158 Revo shelf');
  assert.equal(fixPartNumbers('541.O6.l58'), '541.06.158');
  assert.equal(fixPartNumbers('448-BCSC-8C pullout'), '448-BCSC-8C pullout'); // real letters stay
  assert.equal(fixPartNumbers('4WCBM-15DM-1'), '4WCBM-15DM-1');
  assert.equal(fixPartNumbers('5WB-2430'), '5WB-2430');
  assert.equal(fixPartNumbers('635-128SN rails'), '635-128SN rails');
  assert.equal(fixPartNumbers('541.06.158B'), '541.06.158B'); // last character never changed
  assert.equal(fixPartNumbers('21" Salice Guides'), '21" Salice Guides');
});

check('new part from a line: number, description, vendor hint', () => {
  assert.deepEqual(splitPart('541.06.158 Revo shelf'), { itemNumber: '541.06.158', name: 'Revo shelf' });
  assert.deepEqual(splitPart('4wcbm-18dm-2 2 bin trash'), { itemNumber: '4WCBM-18DM-2', name: '2 bin trash' });
  assert.deepEqual(splitPart('21" Salice Guides'), { itemNumber: null, name: '21" Salice Guides' });
  assert.deepEqual(splitPart('2200 hinge'), { itemNumber: null, name: '2200 hinge' }); // a short bare number is not a code
  assert.deepEqual(splitPart('  - Lazy susan '), { itemNumber: null, name: 'Lazy susan' });
  assert.equal(guessVendor('541.32.460'), 'Häfele');
  assert.equal(guessVendor('448-BCSC-5C'), 'Rev-A-Shelf');
  assert.equal(guessVendor('4WCBM-15DM-1'), 'Rev-A-Shelf');
  assert.equal(guessVendor('12345'), null);
  assert.equal(vendorKey('Häfele'), vendorKey('hafele'));
  assert.ok(vendorKey('Hafele America Co.').startsWith(vendorKey('Häfele')));
  assert.deepEqual(cleanNewPart({ vendorName: ' Rev-A-Shelf ', itemNumber: '448-BCSC-5C', name: '' }),
    { vendorId: null, vendorName: 'Rev-A-Shelf', itemNumber: '448-BCSC-5C', name: '448-BCSC-5C' });
  assert.throws(() => cleanNewPart({ itemNumber: 'X1' }), /vendor/);
  assert.throws(() => cleanNewPart({ vendorName: 'A', itemNumber: ' ', name: '' }), /number or a description/);
  assert.throws(() => cleanNewPart({ vendorId: 'nope', name: 'x' }), /vendor is invalid/);
});

check('job line: first line, or a later "#NNNN" line with what is above it left out', () => {
  assert.equal(findJobLine(['#1234-Smith', '4) Hinges']).index, 0);
  assert.equal(findJobLine(['ESTRADA MAIN HOUSE', '4) Hinges']).index, 0); // no number: still the job line
  assert.equal(findJobLine(['5', 'remaining days WEDNESDAY', '03', '#1234SMITH 10/8/25', '15) 21" Guides']).index, 3);
  assert.equal(findJobLine(['4) Hinges', '2) Guides']).index, -1);
  assert.equal(findJobLine(['4) Hinges', '#1234 Smith']).index, -1); // a list that starts with a part has no job line
  assert.equal(findJobLine([]).index, -1);
});

check('junk lines: other scripts, unclear reads, bare dates; numbers and clear quantities stay', () => {
  assert.equal(junkReason('DWC 2后 第一=科 0508 B トEU 620', 0.52), 'not English text');
  assert.equal(junkReason('541.32.460 Lemans 60', 0.98), null);
  assert.equal(junkReason('21” Grass Guides × 2 • stock', 0.9), null);
  assert.equal(junkReason('ab', 0.3), 'unclear');
  assert.equal(junkReason('15) 21" Guides', 0.2), null);
  assert.equal(junkReason('10/8/25', 0.94), 'a date');
  assert.equal(junkReason('2200', 0.43), null); // can be a part number
  assert.equal(junkReason('  ', 0.9), 'empty');
});

check('job picker: recent jobs (this or last year, or newest numbers) first, temporary refs on top', () => {
  const rows = [
    { id: '1', job_ref: '#4104', job_name: 'Old', job_number: '4104', section: 'YEAR 2021' },
    { id: '2', job_ref: '#4794', job_name: 'A', job_number: '4794', section: 'YEAR 2025' },
    { id: '3', job_ref: '#6368', job_name: 'B', job_number: '6368', section: '# - Someone ( Kitchen )' },
    { id: '4', job_ref: 'T25-MAXWELL', job_name: 'Maxwell', job_number: null, section: 'YEAR 2025' },
    { id: '5', job_ref: '#5865', job_name: 'C', job_number: '5865', section: '92 jobs' },
    { id: '6', job_ref: 'T22-HARDER', job_name: 'Harder', job_number: null, section: '92 jobs' },
    { id: '7', job_ref: '#6365', job_name: 'D', job_number: '6365', section: null },
    { id: '8', job_ref: '#8523', job_name: 'Typo', job_number: '8523', section: 'YEAR 2021' },
  ];
  const out = orderJobsForPicker(rows, new Date('2026-12-03T12:00:00'));
  assert.deepEqual(out.map((j) => j.id), ['4', '3', '7', '2', '6', '8', '5', '1']);
  assert.deepEqual(out.map((j) => j.recent), [true, true, true, true, false, false, false, false]);
  assert.deepEqual(out[0], { id: '4', jobRef: 'T25-MAXWELL', name: 'Maxwell', recent: true });
});

const at = process.argv.indexOf('--read');
if (at > 0) {
  const fs = await import('node:fs');
  const { readList } = await import('../api/_lib/ocr/reader.js');
  const r = await readList(fs.readFileSync(process.argv[at + 1]));
  console.log(`\nread in ${r.ms} ms, job line "${r.jobLine}" (job ${r.jobNumber ?? 'not read'})`);
  for (const it of r.items) console.log(String(it.qty ?? '?').padStart(4), it.qtyClear ? '      ' : it.qtyLikely ? 'likely' : 'CHECK ', it.text);
}

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
