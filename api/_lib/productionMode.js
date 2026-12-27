/* global process */
/**
 * Which tables and buckets the production module uses, and whether it may save to them.
 *   PRODUCTION_DB_MODE=live       the live tables (db/production/015) and buckets, instead of the dev_ ones
 *   PRODUCTION_LIVE_WRITES=1      saving to the live tables. Without it live mode only reads, so having the tables there, or
 *                                 pointing a site at them to look, changes nothing
 * A preview with READ_ONLY_PREVIEW=1 cannot save to the live tables either way (readonly.js).
 */
export const tableMode = () => (process.env.PRODUCTION_DB_MODE === 'live' ? 'live' : 'dev');
export const canWrite = () => tableMode() === 'dev' || process.env.PRODUCTION_LIVE_WRITES === '1';
export const NOT_ON = 'Saving is not switched on for the live tables yet';
export const BUCKET_NAMES = ['vendor-catalogs', 'order-photos'];
export const bucketName = (name) => (tableMode() === 'live' ? name : `dev-${name}`);
