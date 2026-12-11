import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, downloadFile } from '../api.js';
import { Stat, Pill, Meter, Empty, ErrorBox, Loading } from '../ui.jsx';

/**
 * Class MCQ quizzes, organised under the DSA topics.
 *
 * Faculty: ClassQuizList (per class, grouped by topic) -> QuizEditor -> QuizResults.
 * Students: MyQuizzes (every class they are in) -> TakeQuiz.
 */

const STATUS_TONE = { draft: '', open: 'ok', closed: 'warn' };
const STATUS_TEXT = { draft: 'draft', open: 'open', closed: 'closed' };
const LETTERS = 'ABCDEF';

/** ISO string -> value for <input type="datetime-local">, in the viewer's own time zone. */
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);

function fmtDateTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function fmtClock(seconds) {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Group quizzes under every topic, in the canonical topic order. */
function byTopic(topics, quizzes) {
  return topics.map((t) => ({ ...t, quizzes: quizzes.filter((q) => q.topic === t.slug) }));
}

/* ==================================================================== *
 * Faculty: the quizzes of one class, grouped by topic
 * ==================================================================== */

export function ClassQuizList() {
  const { id } = useParams();
  const [data, setData] = useState(null);
  const [cls, setCls] = useState(null);
  const [error, setError] = useState(null);
  const [showEmpty, setShowEmpty] = useState(false);

  const load = () => {
    setError(null);
    api(`/classes/${id}/quizzes`).then(setData).catch((e) => setError(e.message));
    api(`/classes/${id}`).then((r) => setCls(r.class)).catch(() => {});
  };
  useEffect(load, [id]);

  if (error && !data) return <div className="page"><ErrorBox error={error} onRetry={load} /></div>;
  if (!data) return <div className="page"><Loading rows={5} /></div>;

  const groups = byTopic(data.topics, data.quizzes);
  const visible = showEmpty ? groups : groups.filter((g) => g.quizzes.length > 0);

  return (
    <div className="page" style={{ maxWidth: 1080 }}>
      <div className="page-head row between" style={{ alignItems: 'flex-start' }}>
        <div>
          <div style={{ fontSize: 12.5, marginBottom: 4 }}><Link to={`/classes/${id}`}>← {cls?.name ?? 'Class dashboard'}</Link></div>
          <h1>Topic quizzes</h1>
          <p>
            Multiple-choice quizzes for this class, under each DSA topic. Every student in the class can answer an open
            quiz once; it is marked automatically, and students see the correct answers after the quiz closes.
          </p>
        </div>
        <NewQuizButton classId={id} topics={data.topics} />
      </div>

      <ErrorBox error={error} />

      <div className="grid cols-4" style={{ marginBottom: 14 }}>
        <Stat label="Quizzes" value={data.quizzes.length} />
        <Stat label="Open now" value={data.quizzes.filter((q) => q.status === 'open').length} />
        <Stat label="Drafts" value={data.quizzes.filter((q) => q.status === 'draft').length} />
        <Stat label="Students in class" value={data.members} />
      </div>

      <label className="row" style={{ gap: 8, marginBottom: 12, cursor: 'pointer', fontSize: 13 }}>
        <input type="checkbox" style={{ width: 'auto' }} checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} />
        <span>Show topics with no quiz yet</span>
      </label>

      {visible.length === 0 ? (
        <div className="card">
          <Empty>No quizzes yet. Pick a topic with “New quiz” to write the first one.</Empty>
        </div>
      ) : (
        visible.map((g) => (
          <div className="card" key={g.slug} style={{ marginBottom: 12 }}>
            <div className="row between" style={{ marginBottom: g.quizzes.length ? 10 : 0 }}>
              <h3 style={{ margin: 0 }}>{g.name}</h3>
              <Link className="btn sm ghost" to={`/classes/${id}/quizzes/new?topic=${g.slug}`}>+ Quiz on {g.name}</Link>
            </div>
            {g.quizzes.length === 0 ? (
              <div style={{ color: 'var(--text-faint)', fontSize: 12.5 }}>No quiz on this topic yet.</div>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr><th>Quiz</th><th>Status</th><th>Questions</th><th>Due</th><th>Submitted</th><th>Average</th><th /></tr>
                  </thead>
                  <tbody>
                    {g.quizzes.map((q) => (
                      <tr key={q.id}>
                        <td><Link to={`/classes/${id}/quizzes/${q.id}`}>{q.title}</Link></td>
                        <td><Pill tone={STATUS_TONE[q.status]}>{STATUS_TEXT[q.status]}</Pill></td>
                        <td>{q.questionCount}{q.timeLimitMinutes ? <span style={{ color: 'var(--text-faint)' }}> · {q.timeLimitMinutes} min</span> : null}</td>
                        <td>{q.dueAt ? fmtDateTime(q.dueAt) : <span style={{ color: 'var(--text-faint)' }}>none</span>}</td>
                        <td>{q.submitted} / {data.members}</td>
                        <td>{q.averagePercent == null ? '—' : `${q.averagePercent}%`}</td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <Link className="btn sm ghost" to={`/classes/${id}/quizzes/${q.id}`}>Results</Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}

function NewQuizButton({ classId, topics }) {
  const navigate = useNavigate();
  const [topic, setTopic] = useState('');
  return (
    <div className="row" style={{ gap: 8 }}>
      <select value={topic} onChange={(e) => setTopic(e.target.value)} style={{ width: 'auto' }} aria-label="Topic for the new quiz">
        <option value="">Choose a topic…</option>
        {topics.map((t) => <option key={t.slug} value={t.slug}>{t.name}</option>)}
      </select>
      <button className="primary" disabled={!topic} onClick={() => navigate(`/classes/${classId}/quizzes/new?topic=${topic}`)}>
        New quiz
      </button>
    </div>
  );
}

/** Compact card on the class dashboard that leads to the quiz list. */
export function ClassQuizzesCard({ classId }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    api(`/classes/${classId}/quizzes`).then(setData).catch(() => {});
  }, [classId]);

  const open = data?.quizzes.filter((q) => q.status === 'open') ?? [];
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="row between">
        <div>
          <h3 style={{ margin: 0 }}>Topic quizzes (MCQ)</h3>
          <div className="card-sub" style={{ margin: '4px 0 0' }}>
            {data
              ? `${data.quizzes.length} quiz${data.quizzes.length === 1 ? '' : 'zes'} across ${new Set(data.quizzes.map((q) => q.topic)).size} topic${new Set(data.quizzes.map((q) => q.topic)).size === 1 ? '' : 's'} · ${open.length} open now`
              : 'Write a multiple-choice quiz under any DSA topic for the whole class.'}
          </div>
        </div>
        <div className="row">
          <Link className="btn sm" to={`/classes/${classId}/quizzes`}>Manage quizzes</Link>
          <Link className="btn sm primary" to={`/classes/${classId}/quizzes/new`}>New quiz</Link>
        </div>
      </div>
    </div>
  );
}

/* ==================================================================== *
 * Faculty: write or edit a quiz
 * ==================================================================== */

const blankQuestion = () => ({ prompt: '', codeSnippet: '', options: ['', '', '', ''], correctIndex: 0, explanation: '', points: 1 });

export function QuizEditor() {
  const { id, quizId } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const editing = Boolean(quizId);

  const [topics, setTopics] = useState(null);
  const [form, setForm] = useState({
    topic: params.get('topic') ?? '',
    title: '',
    description: '',
    dueAt: '',
    timeLimitMinutes: '',
    questions: [blankQuestion()],
  });
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(!editing);

  useEffect(() => {
    api(`/classes/${id}/quizzes`).then((r) => setTopics(r.topics)).catch((e) => setError(e.message));
    if (!editing) return;
    api(`/classes/${id}/quizzes/${quizId}`)
      .then((r) => {
        const s = r.results.summary;
        setLocked(s.submitted + s.inProgress > 0);
        setForm({
          topic: r.quiz.topic,
          title: r.quiz.title,
          description: r.quiz.description ?? '',
          dueAt: toLocalInput(r.quiz.dueAt),
          timeLimitMinutes: r.quiz.timeLimitMinutes ?? '',
          storedStatus: r.quiz.storedStatus,
          questions: r.questions.map((q) => ({
            prompt: q.prompt,
            codeSnippet: q.codeSnippet ?? '',
            options: q.options,
            correctIndex: q.correctIndex,
            explanation: q.explanation ?? '',
            points: q.points,
          })),
        });
        setLoaded(true);
      })
      .catch((e) => setError(e.message));
  }, [id, quizId, editing]);

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const setQ = (i, patch) => setForm((f) => ({ ...f, questions: f.questions.map((q, j) => (j === i ? { ...q, ...patch } : q)) }));
  const moveQ = (i, d) => setForm((f) => {
    const qs = [...f.questions];
    const j = i + d;
    if (j < 0 || j >= qs.length) return f;
    [qs[i], qs[j]] = [qs[j], qs[i]];
    return { ...f, questions: qs };
  });
  const removeQ = (i) => setForm((f) => ({ ...f, questions: f.questions.filter((_, j) => j !== i) }));
  const setOption = (i, k, value) => setQ(i, { options: form.questions[i].options.map((o, j) => (j === k ? value : o)) });
  const addOption = (i) => setQ(i, { options: [...form.questions[i].options, ''] });
  const removeOption = (i, k) => {
    const q = form.questions[i];
    const options = q.options.filter((_, j) => j !== k);
    const correctIndex = q.correctIndex === k ? 0 : q.correctIndex > k ? q.correctIndex - 1 : q.correctIndex;
    setQ(i, { options, correctIndex });
  };

  /** Problems the server would reject, said in the editor's own terms. */
  const problems = useMemo(() => {
    const out = [];
    if (!form.topic) out.push('Choose a topic.');
    if (!form.title.trim()) out.push('Give the quiz a title.');
    form.questions.forEach((q, i) => {
      if (!q.prompt.trim()) out.push(`Question ${i + 1} has no question text.`);
      const opts = q.options.map((o) => o.trim());
      if (opts.some((o) => !o)) out.push(`Question ${i + 1} has an empty option.`);
      if (new Set(opts.map((o) => o.toLowerCase())).size !== opts.length) out.push(`Question ${i + 1} has two identical options.`);
    });
    return out;
  }, [form]);

  const save = async (status) => {
    setBusy(true);
    setError(null);
    const body = {
      topic: form.topic,
      title: form.title.trim(),
      description: form.description,
      status,
      dueAt: fromLocalInput(form.dueAt),
      timeLimitMinutes: form.timeLimitMinutes === '' ? null : Number(form.timeLimitMinutes),
      questions: form.questions.map((q) => ({
        prompt: q.prompt.trim(),
        codeSnippet: q.codeSnippet.trim() ? q.codeSnippet : null,
        options: q.options.map((o) => o.trim()),
        correctIndex: q.correctIndex,
        explanation: q.explanation,
        points: Number(q.points) || 1,
      })),
    };
    try {
      const r = editing
        ? await api(`/classes/${id}/quizzes/${quizId}`, { method: 'PUT', body })
        : await api(`/classes/${id}/quizzes`, { method: 'POST', body });
      navigate(`/classes/${id}/quizzes/${r.quiz.id}`);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  if (!loaded || !topics) return <div className="page">{error ? <ErrorBox error={error} /> : <Loading rows={5} />}</div>;

  if (locked) {
    return (
      <div className="page" style={{ maxWidth: 760 }}>
        <div className="card" role="alert">
          <h3>This quiz can no longer be edited</h3>
          <div className="card-sub">
            Students have already started it, so changing its questions would make their marks inconsistent. You can still
            change its due date or status, or close it, from the results page.
          </div>
          <Link className="btn sm primary" to={`/classes/${id}/quizzes/${quizId}`}>Go to results</Link>
        </div>
      </div>
    );
  }

  const totalPoints = form.questions.reduce((s, q) => s + (Number(q.points) || 1), 0);

  return (
    <div className="page" style={{ maxWidth: 900 }}>
      <div className="page-head">
        <div style={{ fontSize: 12.5, marginBottom: 4 }}>
          <Link to={editing ? `/classes/${id}/quizzes/${quizId}` : `/classes/${id}/quizzes`}>← {editing ? 'Quiz results' : 'Topic quizzes'}</Link>
        </div>
        <h1>{editing ? 'Edit quiz' : 'New quiz'}</h1>
        <p>Single-answer multiple choice. Mark the correct option of each question with its radio button.</p>
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="grid cols-2">
          <div className="field">
            <label htmlFor="qz-topic">DSA topic</label>
            <select id="qz-topic" value={form.topic} onChange={(e) => set({ topic: e.target.value })}>
              <option value="">Choose a topic…</option>
              {topics.map((t) => <option key={t.slug} value={t.slug}>{t.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="qz-title">Title</label>
            <input id="qz-title" value={form.title} maxLength={120} placeholder="e.g. Arrays — Quiz 1" onChange={(e) => set({ title: e.target.value })} />
          </div>
        </div>
        <div className="field">
          <label htmlFor="qz-desc">Instructions for students (optional)</label>
          <textarea id="qz-desc" rows={2} maxLength={2000} value={form.description} onChange={(e) => set({ description: e.target.value })} />
        </div>
        <div className="grid cols-2">
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor="qz-due">Due (optional) — the quiz closes automatically at this time</label>
            <input id="qz-due" type="datetime-local" value={form.dueAt} onChange={(e) => set({ dueAt: e.target.value })} />
          </div>
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor="qz-limit">Time limit in minutes (optional) — counted from when each student starts</label>
            <input id="qz-limit" type="number" min={1} max={300} value={form.timeLimitMinutes} onChange={(e) => set({ timeLimitMinutes: e.target.value })} />
          </div>
        </div>
      </div>

      {form.questions.map((q, i) => (
        <div className="card" key={i} style={{ marginBottom: 12 }}>
          <div className="row between" style={{ marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>Question {i + 1}</h3>
            <div className="row" style={{ gap: 6 }}>
              <label style={{ fontSize: 12, color: 'var(--text-faint)' }} htmlFor={`qz-pts-${i}`}>Marks</label>
              <input id={`qz-pts-${i}`} type="number" min={1} max={10} value={q.points} onChange={(e) => setQ(i, { points: e.target.value })} style={{ width: 60 }} />
              <button className="sm ghost" onClick={() => moveQ(i, -1)} disabled={i === 0} aria-label={`Move question ${i + 1} up`}>↑</button>
              <button className="sm ghost" onClick={() => moveQ(i, 1)} disabled={i === form.questions.length - 1} aria-label={`Move question ${i + 1} down`}>↓</button>
              <button className="sm ghost" onClick={() => removeQ(i)} disabled={form.questions.length === 1}>Remove</button>
            </div>
          </div>
          <div className="field">
            <label htmlFor={`qz-prompt-${i}`}>Question</label>
            <textarea id={`qz-prompt-${i}`} rows={2} maxLength={2000} value={q.prompt} onChange={(e) => setQ(i, { prompt: e.target.value })} />
          </div>
          <details style={{ marginBottom: 10 }} open={Boolean(q.codeSnippet)}>
            <summary style={{ cursor: 'pointer', color: 'var(--text-dim)', fontSize: 12.5 }}>Code snippet (optional)</summary>
            <textarea className="mono" rows={5} maxLength={4000} spellCheck={false} value={q.codeSnippet} onChange={(e) => setQ(i, { codeSnippet: e.target.value })} style={{ marginTop: 6 }} />
          </details>
          <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
            <legend style={{ fontSize: 12.5, color: 'var(--text-dim)', marginBottom: 6 }}>Options — select the correct one</legend>
            {q.options.map((o, k) => (
              <div className="row" key={k} style={{ gap: 8, marginBottom: 6 }}>
                <input
                  type="radio"
                  name={`qz-correct-${i}`}
                  checked={q.correctIndex === k}
                  onChange={() => setQ(i, { correctIndex: k })}
                  style={{ width: 'auto' }}
                  aria-label={`Option ${LETTERS[k]} is correct`}
                />
                <span className="mono" style={{ width: 16 }}>{LETTERS[k]}</span>
                <input value={o} maxLength={500} onChange={(e) => setOption(i, k, e.target.value)} style={{ flex: 1 }} aria-label={`Option ${LETTERS[k]}`} />
                <button className="sm ghost" onClick={() => removeOption(i, k)} disabled={q.options.length <= 2} aria-label={`Remove option ${LETTERS[k]}`}>✕</button>
              </div>
            ))}
            {q.options.length < 6 ? <button className="sm ghost" onClick={() => addOption(i)}>+ Add option</button> : null}
          </fieldset>
          <div className="field" style={{ marginTop: 10, marginBottom: 0 }}>
            <label htmlFor={`qz-why-${i}`}>Explanation shown after the quiz closes (optional)</label>
            <textarea id={`qz-why-${i}`} rows={2} maxLength={2000} value={q.explanation} onChange={(e) => setQ(i, { explanation: e.target.value })} />
          </div>
        </div>
      ))}

      <button onClick={() => setForm((f) => ({ ...f, questions: [...f.questions, blankQuestion()] }))} style={{ marginBottom: 14 }}>
        + Add question
      </button>

      <div className="card" style={{ position: 'sticky', bottom: 0 }}>
        <ErrorBox error={error} />
        {problems.length ? (
          <ul style={{ margin: '0 0 10px', paddingLeft: 18, fontSize: 12.5, color: 'var(--warn)' }}>
            {problems.slice(0, 5).map((p) => <li key={p}>{p}</li>)}
          </ul>
        ) : null}
        <div className="row between">
          <span style={{ color: 'var(--text-faint)', fontSize: 12.5 }}>
            {form.questions.length} question{form.questions.length === 1 ? '' : 's'} · {totalPoints} mark{totalPoints === 1 ? '' : 's'}
          </span>
          <div className="row">
            <button onClick={() => save('draft')} disabled={busy || problems.length > 0}>
              {busy ? <span className="spin" /> : null} Save as draft
            </button>
            <button className="primary" onClick={() => save('open')} disabled={busy || problems.length > 0}>
              {busy ? <span className="spin" /> : null} {editing && form.storedStatus === 'open' ? 'Save' : 'Save and open to class'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ==================================================================== *
 * Faculty: one quiz — controls, per-student marks, per-question breakdown
 * ==================================================================== */

export function QuizResults() {
  const { id, quizId } = useParams();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [due, setDue] = useState('');
  const [tab, setTab] = useState('students');

  const load = () => {
    setError(null);
    api(`/classes/${id}/quizzes/${quizId}`)
      .then((r) => { setData(r); setDue(toLocalInput(r.quiz.dueAt)); })
      .catch((e) => setError(e.message));
  };
  useEffect(load, [id, quizId]);

  // Keep the tally fresh while the quiz is open.
  useEffect(() => {
    if (data?.quiz.status !== 'open') return undefined;
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.quiz.status]);

  if (error && !data) return <div className="page"><ErrorBox error={error} onRetry={load} /></div>;
  if (!data) return <div className="page"><Loading rows={5} /></div>;

  const { quiz, questions, results } = data;
  const s = results.summary;
  const started = s.submitted + s.inProgress > 0;

  const patch = async (body, confirmText) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/classes/${id}/quizzes/${quizId}`, { method: 'PATCH', body });
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm(`Delete "${quiz.title}"${s.submitted ? ` and the ${s.submitted} submission${s.submitted === 1 ? '' : 's'} to it` : ''}? This cannot be undone.`)) return;
    try {
      await api(`/classes/${id}/quizzes/${quizId}`, { method: 'DELETE' });
      navigate(`/classes/${id}/quizzes`);
    } catch (e) {
      setError(e.message);
    }
  };

  const exportCsv = async () => {
    try {
      await downloadFile(`/classes/${id}/quizzes/${quizId}/results.csv`, `${quiz.title.replace(/[^a-z0-9]+/gi, '-')}.csv`);
    } catch (e) {
      setError(e.message);
    }
  };

  const reopenBody = quiz.dueAt && new Date(quiz.dueAt) < new Date() ? { status: 'open', dueAt: null } : { status: 'open' };

  return (
    <div className="page" style={{ maxWidth: 1080 }}>
      <div className="page-head row between" style={{ alignItems: 'flex-start' }}>
        <div>
          <div style={{ fontSize: 12.5, marginBottom: 4 }}><Link to={`/classes/${id}/quizzes`}>← Topic quizzes · {data.class.name}</Link></div>
          <h1>{quiz.title}</h1>
          <p>
            <Pill>{quiz.topicName}</Pill>{' '}
            <Pill tone={STATUS_TONE[quiz.status]}>{STATUS_TEXT[quiz.status]}</Pill>{' '}
            {questions.length} questions · {s.maxScore} marks
            {quiz.timeLimitMinutes ? ` · ${quiz.timeLimitMinutes} min limit` : ''}
            {quiz.dueAt ? ` · due ${fmtDateTime(quiz.dueAt)}` : ''}
          </p>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {quiz.status === 'draft' ? (
            <button className="primary" disabled={busy} onClick={() => patch({ status: 'open' })}>Open to class</button>
          ) : null}
          {quiz.status === 'open' ? (
            <button disabled={busy} onClick={() => patch({ status: 'closed' }, 'Close the quiz now? Students who have not submitted will no longer be able to, and everyone who has will see the correct answers.')}>
              Close now
            </button>
          ) : null}
          {quiz.status === 'closed' ? (
            <button disabled={busy} onClick={() => patch(reopenBody, reopenBody.dueAt === null ? 'The due time has passed, so reopening also removes it. Reopen?' : null)}>
              Reopen
            </button>
          ) : null}
          {!started ? <Link className="btn" to={`/classes/${id}/quizzes/${quizId}/edit`}>Edit questions</Link> : null}
          <button onClick={exportCsv}>Export CSV</button>
          <button className="ghost" onClick={remove}>Delete</button>
        </div>
      </div>

      <ErrorBox error={error} />

      {quiz.status === 'draft' ? (
        <div className="alert info" style={{ marginBottom: 14 }}>This quiz is a draft. Students cannot see it until you open it.</div>
      ) : null}

      <div className="grid cols-5" style={{ marginBottom: 14 }}>
        <Stat label="Students" value={s.members} />
        <Stat label="Submitted" value={s.submitted} />
        <Stat label="In progress" value={s.inProgress} />
        <Stat label="Not started" value={s.notStarted} />
        <Stat label="Average" value={s.averagePercent == null ? '—' : `${s.averagePercent}%`} />
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor="qr-due">Due date</label>
            <input id="qr-due" type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
          </div>
          <button className="sm" disabled={busy || due === toLocalInput(quiz.dueAt)} onClick={() => patch({ dueAt: fromLocalInput(due) })}>Save due date</button>
          {quiz.dueAt ? <button className="sm ghost" disabled={busy} onClick={() => patch({ dueAt: null })}>Remove due date</button> : null}
        </div>
      </div>

      <div className="row" style={{ gap: 6, marginBottom: 10 }} role="tablist">
        {[['students', 'Students'], ['questions', 'Questions']].map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`sm ${tab === k ? 'primary' : 'ghost'}`} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'students' ? (
        <div className="card">
          {results.students.length === 0 ? (
            <Empty>No students in this class yet.</Empty>
          ) : (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr><th>Student</th><th>Status</th><th>Score</th><th>Submitted</th><th>Answers</th></tr>
                </thead>
                <tbody>
                  {results.students.map((st) => (
                    <tr key={st.id}>
                      <td>
                        <Link to={`/classes/${id}/students/${st.id}`}>{st.name}</Link>
                        <div style={{ color: 'var(--text-faint)', fontSize: 11.5 }}>{st.rollNo ? `${st.rollNo} · ` : ''}{st.email}</div>
                      </td>
                      <td>
                        <Pill tone={st.status === 'submitted' ? 'ok' : st.status === 'in_progress' ? 'warn' : ''}>
                          {st.status.replace('_', ' ')}
                        </Pill>
                      </td>
                      <td style={{ minWidth: 110 }}>
                        {st.status === 'submitted' ? (
                          <>
                            <div style={{ fontSize: 12 }}>{st.score} / {st.maxScore} ({st.percent}%)</div>
                            <Meter value={st.percent} />
                          </>
                        ) : '—'}
                      </td>
                      <td>{st.submittedAt ? fmtDateTime(st.submittedAt) : '—'}</td>
                      <td>
                        {st.answers ? (
                          <div className="row" style={{ gap: 3, flexWrap: 'wrap' }}>
                            {questions.map((q, i) => {
                              const a = st.answers[i];
                              const ok = a === q.correctIndex;
                              return (
                                <span
                                  key={i}
                                  className="mono"
                                  title={`Q${i + 1}: ${a == null ? 'skipped' : `answered ${LETTERS[a]}`}${ok ? ' (correct)' : ''}`}
                                  style={{
                                    fontSize: 11, padding: '1px 5px', borderRadius: 4,
                                    background: a == null ? 'var(--bg-elev-2)' : ok ? 'var(--ok-bg)' : 'var(--bad-bg)',
                                    color: a == null ? 'var(--text-faint)' : ok ? 'var(--ok)' : 'var(--bad)',
                                  }}
                                >
                                  {i + 1}{a == null ? '–' : LETTERS[a]}
                                </span>
                              );
                            })}
                          </div>
                        ) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        questions.map((q, i) => {
          const pq = results.perQuestion[i];
          const answered = s.submitted;
          return (
            <div className="quiz-item" key={i}>
              <div className="row" style={{ gap: 8, alignItems: 'flex-start', marginBottom: 8 }}>
                <span className="quiz-n">{i + 1}</span>
                <div style={{ flex: 1, minWidth: 0, fontWeight: 550, whiteSpace: 'pre-wrap' }}>{q.prompt}</div>
                <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>{q.points} mark{q.points === 1 ? '' : 's'}</span>
                {pq.percentCorrect != null ? <Pill tone={pq.percentCorrect >= 70 ? 'ok' : pq.percentCorrect >= 40 ? 'warn' : 'bad'}>{pq.percentCorrect}% correct</Pill> : null}
              </div>
              {q.codeSnippet ? <pre className="coaching-code">{q.codeSnippet}</pre> : null}
              {q.options.map((o, k) => {
                const n = pq.optionCounts[k];
                const pct = answered ? Math.round((n / answered) * 100) : 0;
                return (
                  <div key={k} style={{ marginBottom: 6 }}>
                    <div className="row between" style={{ fontSize: 13 }}>
                      <span style={{ fontWeight: k === q.correctIndex ? 650 : 400, color: k === q.correctIndex ? 'var(--ok)' : undefined }}>
                        {LETTERS[k]}. {o}{k === q.correctIndex ? ' ✓' : ''}
                      </span>
                      <span className="mono" style={{ fontSize: 12, color: 'var(--text-faint)' }}>{n} ({pct}%)</span>
                    </div>
                    <Meter value={pct} />
                  </div>
                );
              })}
              {pq.skipped ? <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>{pq.skipped} skipped</div> : null}
              {q.explanation ? <div className="quiz-why">{q.explanation}</div> : null}
            </div>
          );
        })
      )}
    </div>
  );
}

/* ==================================================================== *
 * Students: every quiz in their class, grouped by topic
 * ==================================================================== */

function studentState(q) {
  if (q.attempt?.submittedAt) return { tone: 'ok', label: 'submitted' };
  if (q.status === 'closed') return { tone: 'bad', label: 'missed' };
  if (q.attempt) return { tone: 'warn', label: 'in progress' };
  return { tone: 'info', label: 'to do' };
}

export function MyQuizzes() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const load = () => {
    setError(null);
    api('/class-quizzes/mine')
      .then(setData)
      .catch((e) => setError(e.message));
  };
  useEffect(load, []);

  if (error && !data) return <div className="page"><ErrorBox error={error} onRetry={load} /></div>;
  if (!data) return <div className="page"><Loading rows={4} /></div>;

  const todo = data.quizzes.filter((q) => q.status === 'open' && !q.attempt?.submittedAt);
  const topics = [...new Map(data.quizzes.map((q) => [q.topic, q.topicName])).entries()];

  return (
    <div className="page" style={{ maxWidth: 980 }}>
      <div className="page-head">
        <h1>Class quizzes</h1>
        <p>Multiple-choice quizzes your faculty set for your class, by topic. Each quiz can be submitted once.</p>
      </div>

      {data.quizzes.length === 0 ? (
        <div className="card">
          <Empty action={<Link to="/classes">Go to My classes</Link>}>
            No quizzes yet. Quizzes appear here once you are in a class and its faculty member opens one.
          </Empty>
        </div>
      ) : (
        <>
          {todo.length ? (
            <div className="alert info" style={{ marginBottom: 14 }}>
              <strong>{todo.length} quiz{todo.length === 1 ? '' : 'zes'} waiting for you: </strong>
              {todo.map((q, i) => (
                <span key={q.id}>{i ? ', ' : ''}<Link to={`/quizzes/${q.classId}/${q.id}`}>{q.title}</Link>{q.dueAt ? ` (due ${fmtDateTime(q.dueAt)})` : ''}</span>
              ))}
            </div>
          ) : null}

          {topics.map(([slug, name]) => (
            <div className="card" key={slug} style={{ marginBottom: 12 }}>
              <h3>{name}</h3>
              <div className="table-scroll">
                <table>
                  <thead><tr><th>Quiz</th><th>Class</th><th>Questions</th><th>Due</th><th>Status</th><th>Score</th><th /></tr></thead>
                  <tbody>
                    {data.quizzes.filter((q) => q.topic === slug).map((q) => {
                      const st = studentState(q);
                      const canTake = q.status === 'open' && !q.attempt?.submittedAt;
                      return (
                        <tr key={q.id}>
                          <td>{q.title}</td>
                          <td>{q.className}</td>
                          <td>{q.questionCount}{q.timeLimitMinutes ? <span style={{ color: 'var(--text-faint)' }}> · {q.timeLimitMinutes} min</span> : null}</td>
                          <td>{q.dueAt ? fmtDateTime(q.dueAt) : '—'}</td>
                          <td><Pill tone={st.tone}>{st.label}</Pill></td>
                          <td>{q.attempt?.submittedAt ? `${q.attempt.score} / ${q.attempt.maxScore}` : '—'}</td>
                          <td style={{ textAlign: 'right' }}>
                            <Link className={`btn sm ${canTake ? 'primary' : 'ghost'}`} to={`/quizzes/${q.classId}/${q.id}`}>
                              {canTake ? (q.attempt ? 'Continue' : 'Take quiz') : 'View'}
                            </Link>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

/* ==================================================================== *
 * Students: take one quiz
 * ==================================================================== */

export function TakeQuiz() {
  const { classId, quizId } = useParams();
  const draftKey = `aca.quiz.${quizId}`;
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [answers, setAnswers] = useState([]);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const submittedRef = useRef(false);

  const accept = (r) => {
    setData(r);
    if (r.questions && !r.attempt?.submittedAt) {
      // Restore choices made before a refresh.
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(draftKey) ?? 'null'); } catch { /* ignore */ }
      setAnswers(Array.isArray(saved) && saved.length === r.questions.length ? saved : r.questions.map(() => null));
    }
  };

  const load = () => {
    setError(null);
    api(`/classes/${classId}/quizzes/${quizId}`).then(accept).catch((e) => setError(e.message));
  };
  useEffect(load, [classId, quizId]);

  const deadline = data?.attempt?.deadline ?? (data && !data.attempt && data.quiz.dueAt) ?? null;
  const secondsLeft = deadline ? Math.round((new Date(deadline).getTime() - now) / 1000) : null;
  const submitted = Boolean(data?.attempt?.submittedAt);
  const taking = data && data.questions && !submitted && data.quiz.status === 'open';

  useEffect(() => {
    if (!taking || !deadline) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [taking, deadline]);

  const choose = (i, k) => {
    setAnswers((prev) => {
      const next = prev.map((a, j) => (j === i ? k : a));
      localStorage.setItem(draftKey, JSON.stringify(next));
      return next;
    });
  };

  const submit = async (auto = false) => {
    if (submittedRef.current) return;
    const unanswered = answers.filter((a) => a == null).length;
    if (!auto && !window.confirm(unanswered
      ? `You have ${unanswered} unanswered question${unanswered === 1 ? '' : 's'}. Submit anyway? You cannot change your answers afterwards.`
      : 'Submit your answers? You cannot change them afterwards.')) return;
    submittedRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const r = await api(`/classes/${classId}/quizzes/${quizId}/submit`, { method: 'POST', body: { answers } });
      localStorage.removeItem(draftKey);
      accept(r);
    } catch (e) {
      submittedRef.current = false;
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  // Hand in automatically when the clock runs out.
  useEffect(() => {
    if (taking && secondsLeft != null && secondsLeft <= 0 && !submittedRef.current) submit(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taking, secondsLeft]);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      accept(await api(`/classes/${classId}/quizzes/${quizId}/start`, { method: 'POST', body: {} }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (error && !data) return <div className="page"><ErrorBox error={error} onRetry={load} /></div>;
  if (!data) return <div className="page"><Loading rows={4} /></div>;

  const { quiz, attempt } = data;
  const answeredCount = answers.filter((a) => a != null).length;

  return (
    <div className="page" style={{ maxWidth: 860 }}>
      <div className="page-head">
        <div style={{ fontSize: 12.5, marginBottom: 4 }}><Link to="/quizzes">← Class quizzes</Link></div>
        <h1>{quiz.title}</h1>
        <p>
          <Pill>{quiz.topicName}</Pill> {data.class.name} · {quiz.questionCount} questions · {quiz.maxScore} marks
          {quiz.timeLimitMinutes ? ` · ${quiz.timeLimitMinutes} min limit` : ''}
          {quiz.dueAt ? ` · due ${fmtDateTime(quiz.dueAt)}` : ''}
        </p>
        {quiz.description ? <p style={{ whiteSpace: 'pre-wrap' }}>{quiz.description}</p> : null}
      </div>

      <ErrorBox error={error} />

      {submitted ? (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="row between">
            <div>
              <h3 style={{ margin: 0 }}>Your score: {attempt.score} / {attempt.maxScore}</h3>
              <div className="card-sub" style={{ margin: '4px 0 0' }}>Submitted {fmtDateTime(attempt.submittedAt)}</div>
            </div>
            <div style={{ fontSize: 26, fontWeight: 700 }}>{attempt.maxScore ? Math.round((attempt.score / attempt.maxScore) * 100) : 0}%</div>
          </div>
          {!data.answersRevealed ? (
            <div className="card-sub" style={{ margin: '10px 0 0' }}>
              The correct answers and explanations will appear here once the quiz closes{quiz.dueAt ? ` (${fmtDateTime(quiz.dueAt)})` : ''}.
            </div>
          ) : null}
        </div>
      ) : quiz.status === 'closed' ? (
        <div className="alert warn" style={{ marginBottom: 14 }}>This quiz has closed{attempt ? '' : ' and you did not take it'}.</div>
      ) : !data.questions ? (
        <div className="card">
          <h3>Ready?</h3>
          <div className="card-sub">
            You will have <strong>{quiz.timeLimitMinutes} minutes</strong> from when you press Start
            {quiz.dueAt ? `, and the quiz closes at ${fmtDateTime(quiz.dueAt)} regardless` : ''}. Your answers are handed in
            automatically when time runs out. You can submit only once.
          </div>
          <button className="primary" onClick={start} disabled={busy}>{busy ? <span className="spin" /> : null} Start quiz</button>
        </div>
      ) : null}

      {data.questions && (taking || data.answersRevealed) ? (
        <>
          {data.questions.map((q, i) => {
            const chosen = data.answersRevealed ? q.yourAnswer : answers[i];
            return (
              <div className="quiz-item" key={i}>
                <div className="row" style={{ gap: 8, alignItems: 'flex-start', marginBottom: 8 }}>
                  <span className="quiz-n">{i + 1}</span>
                  <div style={{ flex: 1, minWidth: 0, fontWeight: 550, whiteSpace: 'pre-wrap' }}>{q.prompt}</div>
                  <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>{q.points} mark{q.points === 1 ? '' : 's'}</span>
                  {data.answersRevealed ? <Pill tone={q.correct ? 'ok' : 'bad'}>{q.yourAnswer == null ? 'skipped' : q.correct ? 'correct' : 'wrong'}</Pill> : null}
                </div>
                {q.codeSnippet ? <pre className="coaching-code">{q.codeSnippet}</pre> : null}
                <div className="quiz-options" role="radiogroup" aria-label={`Question ${i + 1}`}>
                  {q.options.map((o, k) => {
                    let cls = '';
                    if (data.answersRevealed) {
                      if (k === q.correctIndex) cls = 'right';
                      else if (k === chosen) cls = 'wrong';
                    }
                    const selected = !data.answersRevealed && chosen === k;
                    return (
                      <button
                        key={k}
                        role="radio"
                        aria-checked={chosen === k}
                        className={`quiz-opt ${cls}`}
                        style={selected ? { borderColor: 'var(--accent)', boxShadow: 'inset 0 0 0 1px var(--accent)', fontWeight: 600 } : undefined}
                        disabled={!taking}
                        onClick={() => choose(i, chosen === k ? null : k)}
                      >
                        <span className="mono" style={{ marginRight: 8 }}>{LETTERS[k]}.</span>{o}
                        {data.answersRevealed && k === chosen ? <span style={{ marginLeft: 'auto', fontSize: 11.5 }}>your answer</span> : null}
                      </button>
                    );
                  })}
                </div>
                {data.answersRevealed && q.explanation ? <div className="quiz-why">{q.explanation}</div> : null}
              </div>
            );
          })}

          {taking ? (
            <div className="card" style={{ position: 'sticky', bottom: 0 }}>
              <div className="row between">
                <span style={{ fontSize: 13 }}>
                  {answeredCount} of {data.questions.length} answered
                  {secondsLeft != null ? (
                    <span className="mono" style={{ marginLeft: 12, fontWeight: 700, color: secondsLeft < 60 ? 'var(--bad)' : undefined }}>
                      {fmtClock(secondsLeft)} left
                    </span>
                  ) : null}
                </span>
                <button className="primary" onClick={() => submit(false)} disabled={busy}>
                  {busy ? <span className="spin" /> : null} Submit answers
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

    </div>
  );
}
