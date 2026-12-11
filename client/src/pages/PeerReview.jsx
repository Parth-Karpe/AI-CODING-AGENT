import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Pill, Empty, ErrorBox, Loading, fmtDate } from '../ui.jsx';

/**
 * Peer review. You can only review solutions to problems you have already
 * solved, and the author is never shown to you (nor you to them).
 */
export default function PeerReview() {
  const [available, setAvailable] = useState(null);
  // Why there is nothing to review, when there is nothing to review.
  const [context, setContext] = useState(null);
  const [questionId, setQuestionId] = useState('');
  const [item, setItem] = useState(undefined); // undefined = not loaded, null = nothing left
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [received, setReceived] = useState(null);

  const loadAvailable = () =>
    api('/peer-review/available').then((r) => {
      setAvailable(r.problems);
      setContext(r);
      return r.problems;
    });

  useEffect(() => {
    loadAvailable().catch((e) => setError(e.message));
    api('/peer-review/received').then((r) => setReceived(r.reviews)).catch((e) => setError(e.message));
  }, []);

  const next = async (qid) => {
    setError(null);
    setItem(undefined);
    setRating(0);
    setComment('');
    try {
      const r = await api(`/peer-review/next?questionId=${encodeURIComponent(qid)}`);
      setItem(r.submission);
    } catch (e) {
      setError(e.message);
      setItem(null);
    }
  };

  const choose = (qid) => {
    setQuestionId(qid);
    setNotice(null);
    if (qid) next(qid);
    else setItem(undefined);
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!rating) { setError('Choose a rating from 1 to 5 first.'); return; }
    setBusy(true);
    setError(null);
    try {
      const r = await api(`/peer-review/${item.id}`, { method: 'POST', body: { rating, comment } });
      const badges = r.newBadges?.length ? ` New badge: ${r.newBadges.map((b) => b.name).join(', ')}.` : '';
      setNotice(`Review sent anonymously. Thank you!${badges}`);
      await loadAvailable();
      next(questionId);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page wide">
      <div className="page-head">
        <h1>Peer review</h1>
        <p>Read a classmate's accepted solution and give constructive feedback. Everyone stays anonymous.</p>
      </div>

      <ErrorBox error={error} />
      {notice ? <div className="alert ok" role="status">{notice}</div> : null}

      <div className="card" style={{ marginBottom: 14 }}>
        <h3>Review a solution</h3>
        {!available ? (
          <Loading rows={1} />
        ) : available.length === 0 ? (
          <Empty>{emptyReason(context)}</Empty>
        ) : (
          <div style={{ maxWidth: 420, marginBottom: 14 }}>
            <label htmlFor="pr-problem">Problem you have solved</label>
            <select id="pr-problem" value={questionId} onChange={(e) => choose(e.target.value)}>
              <option value="">Choose a problem…</option>
              {available.map((p) => (
                <option key={p.questionId} value={p.questionId}>{p.title} ({p.reviewable} to review)</option>
              ))}
            </select>
          </div>
        )}

        {questionId && item === undefined ? <Loading rows={3} /> : null}
        {questionId && item === null ? <Empty>You've reviewed everything available for this problem.</Empty> : null}

        {item ? (
          <form onSubmit={submit}>
            <div className="row" style={{ marginBottom: 8 }}>
              <strong>{item.questionTitle}</strong>
              <Pill>{item.language}</Pill>
              <Pill tone="info">author hidden</Pill>
            </div>
            <pre tabIndex={0} aria-label="Solution to review" style={{ maxHeight: 360, overflow: 'auto' }}><code>{item.code}</code></pre>

            <fieldset style={{ border: 0, padding: 0, margin: '14px 0 10px' }}>
              <legend style={{ fontSize: 12, color: 'var(--text-dim)', fontWeight: 550, marginBottom: 5 }}>
                How clear and well-structured is this solution?
              </legend>
              <div className="row" role="radiogroup" aria-label="Rating from 1 to 5">
                {[1, 2, 3, 4, 5].map((n) => (
                  <label key={n} className="row" style={{ gap: 5, cursor: 'pointer', margin: 0 }}>
                    <input type="radio" name="rating" style={{ width: 'auto' }} checked={rating === n} onChange={() => setRating(n)} />
                    {n}
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="field">
              <label htmlFor="pr-comment">Comment (optional) — what is good, and what could be clearer?</label>
              <textarea id="pr-comment" rows={3} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
            </div>
            <div className="row">
              <button className="primary" disabled={busy}>{busy ? <span className="spin" /> : null} Send review</button>
              <button type="button" className="ghost" onClick={() => next(questionId)} disabled={busy}>Skip</button>
            </div>
          </form>
        ) : null}
      </div>

      <div className="card">
        <h3>Reviews of your solutions</h3>
        {!received ? (
          <Loading rows={2} />
        ) : received.length === 0 ? (
          <Empty>No one has reviewed your solutions yet.</Empty>
        ) : (
          <table>
            <thead><tr><th scope="col">Problem</th><th scope="col">Rating</th><th scope="col">Comment</th><th scope="col">When</th></tr></thead>
            <tbody>
              {received.map((r, i) => (
                <tr key={i}>
                  <td>{r.questionTitle}</td>
                  <td className="mono"><span aria-label={`${r.rating} out of 5`}>{'★'.repeat(r.rating)}{'☆'.repeat(5 - r.rating)}</span></td>
                  <td>{r.comment || <span style={{ color: 'var(--text-faint)' }}>—</span>}</td>
                  <td>{fmtDate(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

/**
 * Peer review needs TWO people to have solved the same problem: you, so a
 * solution is no longer a spoiler, and somebody else, so there is something to
 * read. "Nothing to review yet" on its own looked like a bug to a student who
 * had just solved several problems, so this says which half is missing.
 */
function emptyReason(context) {
  if (!context) return 'Nothing to review yet.';
  const { solvedCount = 0, waiting = [], reviewedAll = 0 } = context;

  if (solvedCount === 0) {
    return 'Solve a problem first. Once you have, other people’s solutions to the same problem appear here.';
  }
  if (reviewedAll > 0 && waiting.length === 0) {
    return `You have reviewed every available solution to the ${solvedCount === 1 ? 'problem' : 'problems'} you have solved. More appear as classmates solve them.`;
  }
  const names = waiting.slice(0, 3).join(', ');
  const more = waiting.length > 3 ? ` and ${waiting.length - 3} more` : '';
  return `You have solved ${solvedCount} problem${solvedCount === 1 ? '' : 's'}, but nobody else has solved ${solvedCount === 1 ? 'it' : 'any of them'} yet${names ? ` (${names}${more})` : ''}. Reviews appear once a classmate solves the same problem.`;
}
