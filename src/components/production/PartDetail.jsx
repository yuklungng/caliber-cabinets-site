import { useEffect, useState } from 'react';
import { captureCall } from './captureLib.js';
import { PartWindow } from './vendorUi.jsx';

const btn = { padding: '8px 14px', border: '1px solid #e5e7eb', borderRadius: '8px', background: '#fff', color: '#374151', fontSize: '14px', fontWeight: '600', cursor: 'pointer', minHeight: '40px' };

// A matched catalog part: its picture, number, name and details, so Mike can see it is the right one.
export default function PartDetail({ id, vendor, onClose }) {
  const [p, setP] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let gone = false;
    captureCall('vendor-part', { params: { id } }).then((d) => { if (!gone) setP(d.part); }).catch((e) => { if (!gone) setErr(e.message); });
    return () => { gone = true; };
  }, [id]);
  const price = p?.price?.price != null ? `$${Number(p.price.price).toFixed(2)}${p.price.unit ? ` / ${p.price.unit}` : ''}` : null;
  return (
    <PartWindow onClose={onClose}>
      <div style={{ padding: '14px 16px', display: 'grid', gap: '10px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', alignItems: 'flex-start' }}>
          <div>
            <div style={{ fontSize: '12px', color: '#6b7280' }}>{[vendor, p?.category].filter(Boolean).join(' · ')}</div>
            <div style={{ fontSize: '16px', fontWeight: '700', color: '#111827' }}>{p?.name ?? (err ? 'Part' : 'Loading…')}</div>
            {p?.itemNumber && <div style={{ fontSize: '14px', color: '#374151', fontFamily: 'ui-monospace, monospace' }}>{p.itemNumber}</div>}
          </div>
          <button type="button" onClick={onClose} style={btn}>Close</button>
        </div>
        {err && <div style={{ color: '#b91c1c', fontSize: '13px' }}>Could not load the part: {err}</div>}
        {p && (p.image
          ? <img src={p.image} alt={p.name} style={{ width: '100%', maxHeight: '55vh', objectFit: 'contain', background: '#f9fafb', borderRadius: '8px' }} />
          : <div style={{ padding: '24px', textAlign: 'center', color: '#9ca3af', background: '#f9fafb', borderRadius: '8px', fontSize: '13px' }}>No picture for this part</div>)}
        {p?.options && <div style={{ whiteSpace: 'pre-line', fontSize: '13px', color: '#374151' }}>{p.options}</div>}
        {p?.description && <div style={{ whiteSpace: 'pre-line', fontSize: '13px', color: '#6b7280' }}>{p.description}</div>}
        {p && (price || p.page) && (
          <div style={{ fontSize: '12px', color: '#6b7280' }}>{[price && `Last price ${price}`, p.page && `Catalog page ${p.page}`].filter(Boolean).join(' · ')}</div>
        )}
      </div>
    </PartWindow>
  );
}
