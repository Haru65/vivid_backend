const day = 86400000;
const date = (d) =>
  d &&
  (typeof d === 'string' && d.length === 10
    ? d
    : new Date(+new Date(d) + 19800000).toISOString().slice(0, 10));
const gap = (a, b) => (a && b ? Math.floor((new Date(a) - new Date(b)) / day) : null);
const month = (d, n = 0) =>
  new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1 + n, 1)).toISOString().slice(0, 7);
const numeric = (v) =>
  v != null && /^-?\d+(\.\d+)?$/.test(String(v).trim()) && Number.isFinite(+v) ? +v : null;
const money = (v) => (numeric(v) == null ? null : Math.round(+v * 100));
const pct = (x, y) => (y && x != null ? (100 * x) / y : null);
function sum(rows, key = 'value') {
  const known = rows.map((r) => r[key]).filter(Number.isFinite);
  return rows.length && !known.length ? null : known.reduce((a, b) => a + b, 0);
}
function avg(rows, key) {
  const valid = rows.filter((r) => Number.isFinite(r[key]));
  return valid.length ? sum(valid, key) / valid.length : null;
}
function groups(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const k = r[key] || 'Unspecified';
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return [...m];
}
const pending = new Set([
  'awaiting_estimation',
  'submitted',
  'assigned',
  'in_progress',
  'revision_requested',
  'revision_requested_by_sales',
  'revision_in_progress',
]);
function stage(r, p) {
  if (/drop/i.test(r.status)) return 'Dropped';
  if (/lost/i.test(r.status)) return 'Lost';
  if (r.handover) return 'Handover';
  if (r.po || r.confirmed || p || r.estimation?.startsWith('po_')) return 'PO Received';
  if (/accept|won/i.test(r.status)) return 'Won';
  if (/hold/i.test(r.status)) return 'On Hold';
  if (/negoti/i.test(r.status)) return 'Negotiation';
  if (r.sent || /proposal|quote|offer[ _-]+submitted/i.test(r.status)) return 'Quotation Sent';
  return pending.has(r.estimation) || /qualif/i.test(r.status) ? 'Estimation' : 'Enquiry';
}
const openStages = ['Enquiry', 'Estimation', 'Quotation Sent', 'Negotiation', 'On Hold'];
const summarize = (rows) => ({
  count: rows.length,
  value: sum(rows),
  missing: rows.filter((r) => r.value == null).length,
});
function page(rows, q) {
  const pages = Math.max(1, Math.ceil(rows.length / 10)),
    current = Math.max(1, Math.min(pages, parseInt(q.page) || 1));
  return {
    ...summarize(rows),
    pages,
    current,
    rows: rows.slice(current * 10 - 10, current * 10).map(({ items, ...r }) => r),
  };
}
// Prepare classifications once per database snapshot. Filtered views never mutate these records.
const prepared = new WeakMap();
function prepare(data) {
  if (prepared.has(data)) return prepared.get(data);
  const { people, sheets, updated } = data,
    today = date(updated);
  const persons = new Map(people.map((r) => [r.id, r]));
  const latest = new Map(
    sheets
      .slice()
      .reverse()
      .map((p) => [p.lead_id, p]),
  );
  const projects = new Map(),
    history = new Map();
  const all = data.leads.map((raw) => {
    const r = { ...raw },
      p = latest.get(r.id),
      person = persons.get(r.owner);
    r.team = person?.team || '0';
    r.teamName = persons.get(r.team)?.name || 'Unallocated';
    r.sales = person?.name || r.assigned_to || 'Unassigned';
    r.stage = stage(r, p);
    r.open = openStages.includes(r.stage);
    r.won = !['Lost', 'Dropped'].includes(r.stage) && (!!r.confirmed || /accept|won/i.test(r.status));
    r.outcome = r.won ? 'Won' : r.stage;
    r.closed = date(
      r.won
        ? r.confirmed || r.entered || r.po_date
        : r.stage === 'Dropped'
          ? r.dropped_at || r.entered
          : r.entered,
    );
    r.margin =
      p && (p.decision === 'approved' || ['approved_by_estimation_head', 'ready_for_erp'].includes(p.state))
        ? numeric(p.margin)
        : null;

    r.quote = money(r.quote);
    r.value = money(p?.basic) ?? r.quote;
    r.estimated = money(r.estimated) ?? r.quote;
    r.age = gap(today, r.enquiry);
    const transitions = {
      Handover: r.handover,
      'PO Received': r.confirmed || p?.received,
      'Quotation Sent': /proposal|quote|offer/i.test(r.status) ? r.entered || r.sent : r.sent,
      Estimation: r.submitted || r.entered,
      'On Hold': r.held_at || r.entered,
    };
    const entry = Object.hasOwn(transitions, r.stage) ? transitions[r.stage] : r.entered;
    r.days = gap(updated, entry);
    r.quoteDays = gap(date(r.sent), r.enquiry);
    if (r.quoteDays < 0) r.quoteDays = null;
    r.work = pending.has(r.estimation)
      ? 'Pending'
      : r.estimation === 'on_hold'
        ? 'On hold'
        : r.estimation && !/^(po_|dropped|cancelled|discarded)/.test(r.estimation)
          ? 'Completed'
          : null;
    r.late = ['Pending', 'On hold'].includes(r.work) && !!r.due && r.due < today;
    r.turn =
      r.work === 'Completed' && r.completed >= r.assigned && r.assigned
        ? (r.completed - r.assigned) / day
        : null;
    r.key = r.project?.trim().toLowerCase().replace(/\s+/g, ' ');
    projects.set(r.key, (projects.get(r.key) || 0) + 1);
    if (
      r.won &&
      r.customer_id &&
      r.closed &&
      (!history.has(r.customer_id) || history.get(r.customer_id) > r.closed)
    )
      history.set(r.customer_id, r.closed);
    return r;
  });
  const result = { all, history, projects, latest };
  prepared.set(data, result);
  return result;
}
function report(data, q, section) {
  const { people, sheets, rules, updated } = data;
  const today = date(updated),
    start = q.startDate,
    end = q.endDate;
  const matches = (r) => (!q.teamId || r.team === q.teamId) && (!q.engineerId || r.owner === q.engineerId);
  const persons = new Map(people.map((r) => [r.id, r]));
  const { all, history, projects, latest } = prepare(data);
  const rows = all.filter(matches).map((r) => ({ ...r })),
    byId = new Map(rows.map((r) => [r.id, r]));
  const queue = sheets
    .filter((p) => byId.has(p.lead_id))
    .map((p) => {
      const r = byId.get(p.lead_id),
        margin = numeric(p.margin),
        value = money(p.basic) ?? r.quote;
      const reasons = [];
      if (rules.margin != null && margin != null && margin < rules.margin) reasons.push('Low margin');
      if (rules.overhead != null && numeric(p.overhead) > rules.overhead) reasons.push('High overhead');
      if (rules.discount != null && numeric(r.discount) > rules.discount) reasons.push('Additional discount');
      if (rules.high != null && value != null && value >= money(rules.high)) reasons.push('High value');
      return {
        ...r,
        sheet: p.sheet,
        request: p.request,
        state: p.state,
        decision: p.decision,
        wait: gap(updated, p.since),
        margin,
        value,
        why: reasons.join(', ') || 'MD review',
      };
    })
    .sort((a, b) => b.wait - a.wait);
  const waiting = queue.filter((p) =>
    ['submitted_to_estimation', 'estimation_in_progress'].includes(p.state),
  );
  const decisions = queue.filter((p) => p.state === 'submitted_to_head' && p.decision === 'pending');
  if (section === 'reminderIds') return waiting.map((p) => p.sheet);
  if (section === 'approvals') return { ...page(decisions, q), updated };
  if (section === 'alert')
    return {
      ...summarize(waiting),
      total: queue.length,
      late: rules.sla == null ? null : waiting.filter((p) => p.wait > rules.sla).length,
      longest: waiting.reduce((n, p) => (p.wait != null && (n == null || p.wait > n) ? p.wait : n), null),
      unknown: waiting.filter((p) => p.wait == null).length,
    };
  const lists = { waiting, decisions, open: rows.filter((r) => r.open), all: rows };
  const watch = [
    ['late', 'Overdue estimations', (r) => r.late, true],
    [
      'idle',
      'High-value quotes without activity',
      (r) =>
        r.open &&
        r.sent &&
        r.quote != null &&
        r.quote >= money(rules.high) &&
        gap(updated, new Date(Math.max(+r.sent, +r.last_activity))) >= rules.idle,
      true,
      rules.high != null && rules.idle != null,
    ],
    ['missing', 'Won without frontsheet', (r) => r.won && !latest.has(r.id), true],
    [
      'conflict',
      'Dropped with active frontsheet',
      (r) =>
        r.stage === 'Dropped' &&
        latest.has(r.id) &&
        !['approved_by_estimation_head', 'ready_for_erp'].includes(latest.get(r.id).state),
      true,
    ],
    [
      'unusual',
      'Verify monetary value',
      (r) => r.value < 0 || (rules.unusual != null && r.value >= money(rules.unusual)),
      true,
    ],
    [
      'soon',
      'Major deals closing soon',
      (r) =>
        r.open &&
        r.value != null &&
        r.value >= money(rules.high) &&
        r.closing >= today &&
        gap(r.closing, today) <= rules.soon,
      false,
      rules.soon != null && rules.high != null,
    ],
    ['follow', 'Overdue follow-ups', (r) => r.overdue_followup, false],
    ['duplicate', 'Possible duplicate projects', (r) => r.key && projects.get(r.key) > 1, false],
  ].map(([key, label, test, severe, enabled = true]) => {
    lists[key] = enabled ? rows.filter(test) : [];
    for (const r of lists[key]) (r.flags ??= []).push(label);
    return {
      key,
      label,
      severe,
      enabled,
      unknown:
        key === 'late' ? rows.filter((r) => ['Pending', 'On hold'].includes(r.work) && !r.due).length : 0,
      ...summarize(lists[key]),
    };
  });
  if (section === 'watch') return watch.sort((a, b) => Number(!!b.count) - Number(!!a.count));
  const inPeriod = (v, a = start, b = end) => date(v) >= a && date(v) <= b;
  const months = [];
  for (let n = 0; month(start, n) <= month(end); n++) months.push(month(start, n));
  const sales = people.filter((p) => matches({ ...p, owner: p.id }));
  const wonMonths = new Set(
    rows.filter((r) => r.won && r.closed).map((r) => r.owner + '-' + r.closed.slice(0, 7)),
  );
  const targets = new Map(data.targets.map((t) => [t.id + '-' + t.month, money(t.amount)]));
  function target(users, periods = months) {
    if (periods === months && (!start.endsWith('-01') || gap(month(end, 1) + '-01', end) !== 1)) return null;
    const values = users
      .filter(
        (u) =>
          (u.active && u.team !== '0') ||
          periods.some((m) => targets.has(u.id + '-' + m)) ||
          periods.some((m) => wonMonths.has(u.id + '-' + m)),
      )
      .flatMap((u) => periods.map((m) => targets.get(u.id + '-' + m)));
    return values.length && values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) : null;
  }
  function metrics(set, users, a = start, b = end) {
    const won = set.filter((r) => r.won && inPeriod(r.closed, a, b)),
      lost = set.filter((r) => r.stage === 'Lost' && inPeriod(r.closed, a, b));
    const sent = set.filter((r) => inPeriod(r.sent, a, b)),
      amount = sum(won),
      goal = target(users);
    return {
      enquiries: set.filter((r) => inPeriod(r.enquiry, a, b)).length,
      quoted: sum(sent, 'quote'),
      sent: sent.length,
      won: won.length,
      lost: lost.length,
      amount,
      target: goal,
      achievement: pct(amount, goal),
      rate: pct(won.length, won.length + lost.length),
      margin: avg(won, 'margin'),
      days: avg(sent, 'quoteDays'),
      pending: set.filter((r) => r.open).length,
    };
  }
  for (const name of ['Won', 'Lost', 'Dropped'])
    lists[name] = rows.filter((r) => r.outcome === name && inPeriod(r.closed));
  lists.rate = [...lists.Won, ...lists.Lost];
  lists.margin = lists.Won.filter((r) => r.margin != null);
  lists.sent = rows.filter((r) => inPeriod(r.sent));
  if (section === 'summary') {
    const prevEnd = date(new Date(+new Date(start) - day));
    const prevStart =
      start.endsWith('-01') && gap(month(end, 1) + '-01', end) === 1
        ? month(start, -months.length) + '-01'
        : date(new Date(+new Date(prevEnd) - gap(end, start) * day));
    return {
      ...metrics(rows, sales),
      previous: metrics(rows, sales, prevStart, prevEnd),
      open: sum(lists.open),
      updated,
      incomplete: rows.filter((r) => ['Won', 'Lost', 'Dropped'].includes(r.outcome) && !r.closed).length,
      missing: [...lists.Won, ...lists.open].filter((r) => r.value == null).length,
    };
  }
  if (section === 'outcome_summary')
    return ['Won', 'Lost', 'Dropped'].map((key) => ({ key, ...summarize(lists[key]) }));
  if (section === 'sales_team_comparison') {
    const teams = new Set([
      ...sales.filter((p) => p.active || rows.some((r) => r.owner === p.id)).map((p) => p.team),
      ...rows.map((r) => r.team),
    ]);
    return [...teams].map((id) => {
      const members = sales.filter((p) => p.team === id),
        set = rows.filter((r) => r.team === id);
      return {
        id,
        name: persons.get(id)?.name || 'Unallocated',
        ...metrics(set, members),
        members: members
          .filter((p) => p.active || set.some((r) => r.owner === p.id))
          .map((p) => ({
            id: p.id,
            name: p.name,
            ...metrics(
              set.filter((r) => r.owner === p.id),
              [p],
            ),
          })),
      };
    });
  }
  if (section === 'monthly_orders_target') {
    const fy = +end.slice(0, 4) - Number(+end.slice(5, 7) < 4) + '-04-01';
    return Array.from({ length: 12 }, (_, i) => {
      const key = month(fy, i),
        set = rows.filter((r) => r.won && r.closed?.startsWith(key));
      return { key, current: key === month(today), target: target(sales, [key]), ...summarize(set) };
    });
  }
  if (section === 'pipeline_by_stage')
    return [...openStages, 'PO Received', 'Handover'].map((key) => {
      const set = rows.filter((r) => r.stage === key);
      return { key, days: avg(set, 'days'), ...summarize(set) };
    });
  if (section === 'loss_analysis') {
    const reasons = new Map(groups(lists.Lost, 'reason'));
    for (const key of data.reasons) if (typeof key === 'string' && !reasons.has(key)) reasons.set(key, []);
    return [...reasons]
      .map(([key, set]) => ({ key, ...summarize(set), share: pct(sum(set), sum(lists.Lost)) }))
      .sort((a, b) => b.value - a.value);
  }
  if (section === 'sales_distribution') return distribution(lists.Won, history);
  const search = (v) =>
    String(v || '')
      .toLowerCase()
      .includes(
        String(q.search || '')
          .trim()
          .toLowerCase(),
      );
  if (section === 'live_deals') {
    const set = (q.view === 'all' ? rows : lists.open).filter(
      (r) =>
        (!q.stage || q.stage === r.stage) && search([r.project, r.customer, r.number, r.sales].join(' ')),
    );
    set.sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
    const deals = q.view === 'all' ? set : set.slice(0, 10);
    return page(q.asc === 'true' ? deals.reverse() : deals, q);
  }
  const work = rows.filter(
    (r) =>
      r.estimator &&
      r.work &&
      inPeriod(r.assigned) &&
      search(r.engineer) &&
      (!q.status || r.work === q.status || (q.status === 'Overdue' && r.late)),
  );
  function performance(set) {
    const completed = set.filter((r) => r.work === 'Completed').length;
    return {
      undated: set.filter((r) => ['Pending', 'On hold'].includes(r.work) && !r.due).length,
      assigned: set.length,
      completed,
      pending: set.filter((r) => r.work === 'Pending').length,
      hold: set.filter((r) => r.work === 'On hold').length,
      overdue: set.filter((r) => r.late).length,
      estimated: sum(set, 'estimated'),
      turn: avg(set, 'turn'),
      rate: pct(completed, set.length),
    };
  }
  if (section === 'estimation_performance') {
    const result = groups(work, 'estimator').map(([id, set]) => ({
      id,
      name: set[0].engineer || id,
      ...performance(set),
    }));
    result.sort(
      (a, b) =>
        (q.sort === 'name'
          ? a.name.localeCompare(b.name)
          : a[q.sort || 'assigned'] - b[q.sort || 'assigned']) * (q.asc === 'true' ? 1 : -1),
    );
    return { ...page(result, q), totals: performance(work) };
  }
  if (section === 'details') {
    let set = lists[q.list] || [];
    if (q.list === 'estimator') set = work.filter((r) => r.estimator === q.id);
    if (q.list === 'stage') set = rows.filter((r) => r.stage === q.id);
    if (q.list === 'project') set = rows.filter((r) => String(r.id) === q.id);
    if (q.list === 'reason') set = lists.Lost.filter((r) => (r.reason || 'Unspecified') === q.id);
    return page(Array.isArray(set) ? set : [], q);
  }
  throw Object.assign(new Error('Unknown report'), { statusCode: 404 });
}
function distribution(won, history) {
  const total = sum(won),
    products = [];
  for (const r of won) {
    const items = Array.isArray(r.items) ? r.items.filter((i) => money(i.amount) > 0) : [];
    const base = items.reduce((n, i) => n + money(i.amount), 0);
    if (!base || r.value == null || (items.length === 1 && r.product)) products.push(r);
    else {
      let left = r.value,
        weight = base;
      items.forEach((item, i) => {
        const value = i === items.length - 1 ? left : Math.round((left * money(item.amount)) / weight);
        weight -= money(item.amount);
        left -= value;
        products.push({ product: item.description, value });
      });
    }
  }
  const split = (set, key) =>
    groups(set, key)
      .map(([key, set]) => ({ key, value: sum(set), share: pct(sum(set), total) }))
      .sort((a, b) => b.value - a.value);
  const share = (test) => pct(sum(won.filter(test)), total);
  return {
    product: split(products, 'product'),
    segment: split(won, 'segment'),
    territory: split(won, 'territory'),
    repeat: share((r) => r.customer_id && history.get(r.customer_id) < r.closed),
    fresh: share((r) => r.customer_id && history.get(r.customer_id) === r.closed),
    unknown: share((r) => !r.customer_id),
  };
}
module.exports = { report, date };
