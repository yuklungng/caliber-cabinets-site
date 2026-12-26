// "Add a job" while it is being typed and sent, without React, so that scripts/test-production-portal.mjs can check it. It is kept
// outside the page: opening a job card, or another part of the admin panel, and coming back finds it as it was left.

export const NEW_JOB = { customer: '', work: '', number: '', deliveryOn: '', installOn: '' };
const CLOSED = { form: null, id: null, sending: false, problem: null, added: null, said: {}, by: null };

/**
 * state: form (what is typed, null when closed), id (of the job to be; the same one until it is added, so sending again never makes
 * two), sending, problem (what the server said), added ({ rowId, name }: added while the person was elsewhere), said (the answers given).
 * send(job): resolves to { rowId } or { error, job, jobs, deal, gone, lost }. user(): who is signed in. newId(): makes an id.
 */
export function createAddForm({ send, user = () => null, newId }) {
  let state = CLOSED;
  const listeners = new Set();
  const set = (next) => { state = next; listeners.forEach((l) => l(state)); };
  const patch = (p) => set({ ...state, ...p });

  return {
    get: () => state,
    subscribe: (listener) => { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
    /** Whether something typed would be lost. */
    typed: () => Boolean(state.form && Object.values(state.form).some((v) => v.trim())),
    open: () => set({ ...CLOSED, form: NEW_JOB, id: newId(), by: user() }),
    close: () => set(CLOSED),
    /** An answer was for the customer or number that was typed then. */
    change: (field, value) => {
      const asked = field === 'number' || field === 'customer';
      patch({ form: { ...state.form, [field]: value }, ...(asked ? { said: {}, ...(state.problem?.deal || state.problem?.jobs ? { problem: null } : {}) } : {}) });
    },
    /** "No, it is not that deal": the number cannot be right then. */
    notThatDeal: () => patch({ problem: { error: `#${state.form.number.replace(/^[\s#]+/, '').trim()} belongs to ${state.problem.deal.name}. Change the number, or leave it empty` } }),
    /** said: an answer to what was asked, { isDeal } or { isNew }. Resolves to the new job's rowId, or null. */
    submit: async (said = {}) => {
      if (state.sending || !state.form?.customer.trim()) return null;
      patch({ sending: true, problem: null, said: { ...state.said, ...said } });
      const { id, form, by } = state;
      const r = await send({ id, ...form, ...state.said, deliveryOn: form.deliveryOn || null, installOn: form.installOn || null });
      if (state.id !== id || user() !== by) { if (state.id === id) set(CLOSED); return null; }
      if (r.rowId) { set({ ...CLOSED, by, added: { rowId: r.rowId, name: form.customer.trim() } }); return r.rowId; }
      patch({ sending: false, problem: r, ...(r.job || r.gone ? { id: newId() } : {}) }); // nothing more will be made under the old one
      return null;
    },
    /** Someone else signed in: what the one before typed is not theirs. */
    forUser: () => { if (state !== CLOSED && state.by !== user()) set(CLOSED); },
  };
}
