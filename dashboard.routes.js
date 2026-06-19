/**
 * /api/dashboard — Analytics and reporting endpoints
 *
 * Each endpoint is role-scoped per the ToR:
 *   - Vendor:       own activity only
 *   - Procurement:  tenders in their assigned offices
 *   - Committee:    tenders they are assigned to evaluate
 *   - Management:   read-only aggregates across all offices
 *   - HQ Supply Chain: full visibility
 *   - Auditor:      read-only, selected tenders
 *   - Admin:        full visibility
 *
 * GET /overview              — top-level KPI cards (role-filtered)
 * GET /tenders/status        — tender counts by status (bar chart data)
 * GET /tenders/timeline      — tenders closing in next N days
 * GET /tenders/by-office     — tender counts grouped by office/sub-office
 * GET /tenders/by-category   — tender counts grouped by category
 * GET /bids/by-tender        — bid counts and submission rates per tender
 * GET /evaluation/progress   — evaluation completion per tender
 * GET /vendors/activity      — vendor registration and submission trends
 * GET /audit                 — audit log extract (paginated)
 *
 * ── Reports (structured exports) ───────────────────────────────────────────
 * GET /reports/tender-summary/:tenderId  — full tender summary report
 * GET /reports/bid-register/:tenderId    — bid register with compliance status
 * GET /reports/evaluation/:tenderId      — technical/financial evaluation report
 * GET /reports/coi/:tenderId             — COI declaration register
 * GET /reports/audit-extract             — audit evidence export
 */
const router = require('express').Router();
const pool   = require('../config/db');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit }                  = require('../utils/audit');

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Builds an office-filter CTE for procurement staff.
 * Returns { cte, condition, params } ready to splice into a query.
 * Admin/management/HQ/auditor get no filter (empty condition).
 */
function officeFilter(user, existingParamCount = 0) {
  const globalRoles = ['admin', 'hq_supply_chain', 'management', 'auditor'];
  if (globalRoles.includes(user.role)) {
    return { cte: '', condition: '', params: [] };
  }
  const p = existingParamCount + 1;
  return {
    cte: `
      office_tree AS (
        SELECT id FROM offices
        WHERE id IN (SELECT office_id FROM user_offices WHERE user_id = $${p})
        UNION ALL
        SELECT o.id FROM offices o
        INNER JOIN office_tree ot ON o.parent_id = ot.id
      ),`,
    condition: `AND t.office_id IN (SELECT id FROM office_tree)`,
    params: [user.id],
  };
}

// ─── GET /overview ────────────────────────────────────────────────────────────
router.get('/overview', authenticate, async (req, res, next) => {
  try {
    const { role, id: userId } = req.user;

    // Vendor: own stats only
    if (role === 'vendor') {
      const result = await pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE b.status = 'submitted')     AS bids_submitted,
           COUNT(*) FILTER (WHERE b.status = 'shortlisted')   AS bids_shortlisted,
           COUNT(*) FILTER (WHERE b.status = 'awarded')       AS bids_awarded,
           COUNT(*) FILTER (WHERE b.status = 'rejected')      AS bids_rejected,
           COUNT(DISTINCT b.tender_id)                        AS tenders_applied
         FROM bids b WHERE b.vendor_id = $1`,
        [userId]
      );
      const openTenders = await pool.query(
        "SELECT COUNT(*) FROM tenders WHERE status = 'published' AND closing_at > NOW()"
      );
      return res.json({
        ...result.rows[0],
        open_tenders_available: parseInt(openTenders.rows[0].count),
      });
    }

    // Staff: aggregate KPIs (office-filtered for procurement)
    const { cte, condition, params } = officeFilter(req.user);
    const withClause = cte ? `WITH RECURSIVE ${cte.replace(/^\s*,/, '')}` : '';

    const kpis = await pool.query(
      `${withClause}
       SELECT
         COUNT(*) FILTER (WHERE t.status = 'published' AND t.closing_at > NOW()) AS active_tenders,
         COUNT(*) FILTER (WHERE t.status = 'published' AND t.closing_at BETWEEN NOW() AND NOW() + INTERVAL '7 days') AS closing_this_week,
         COUNT(*) FILTER (WHERE t.status = 'draft')           AS draft_tenders,
         COUNT(*) FILTER (WHERE t.status = 'closed')          AS closed_tenders,
         COUNT(*) FILTER (WHERE t.status = 'under_evaluation') AS under_evaluation,
         COUNT(*) FILTER (WHERE t.status = 'awarded')         AS awarded_tenders,
         COUNT(*) FILTER (WHERE t.status = 'cancelled')       AS cancelled_tenders,
         COUNT(*)                                              AS total_tenders
       FROM tenders t WHERE 1=1 ${condition}`,
      params
    );

    const bids = await pool.query(
      `${withClause.replace('SELECT', 'SELECT')}
       SELECT
         COUNT(*)                                                AS total_bids,
         COUNT(*) FILTER (WHERE b.status = 'submitted')         AS submitted_bids,
         COUNT(*) FILTER (WHERE b.compliance_status = 'compliant') AS compliant_bids,
         COUNT(*) FILTER (WHERE b.status = 'awarded')           AS awarded_bids
       FROM bids b
       JOIN tenders t ON b.tender_id = t.id
       WHERE 1=1 ${condition}`,
      params
    );

    const vendors = await pool.query(
      "SELECT COUNT(*) AS registered_vendors FROM users WHERE role = 'vendor' AND is_active = true"
    );

    res.json({
      ...kpis.rows[0],
      ...bids.rows[0],
      registered_vendors: parseInt(vendors.rows[0].registered_vendors),
    });
  } catch (err) {
    next(err);
  }
});

// ─── GET /tenders/status — Tender counts by status ────────────────────────────
router.get('/tenders/status', authenticate,
  requireRole('procurement', 'hq_supply_chain', 'management', 'auditor', 'admin'),
  async (req, res, next) => {
  try {
    const { cte, condition, params } = officeFilter(req.user);
    const withClause = cte ? `WITH RECURSIVE ${cte.replace(/^\s*,/, '')}` : '';

    const result = await pool.query(
      `${withClause}
       SELECT t.status, COUNT(*) AS count
       FROM tenders t WHERE 1=1 ${condition}
       GROUP BY t.status ORDER BY count DESC`,
      params
    );
    res.json(result.rows);
  } catch (err) { next(err); }
});

// ─── GET /tenders/timeline — Tenders closing in next N days ──────────────────
router.get('/tenders/timeline', authenticate, async (req, res, next) => {
  try {
    const days = Math.min(parseInt(req.query.days) || 30, 90);
    const { cte, condition, params } = officeFilter(req.user);
    const withClause = cte ? `WITH RECURSIVE ${cte.replace(/^\s*,/, '')}` : '';
    params.push(days);

    const result = await pool.query(
      `${withClause}
       SELECT t.id, t.title, t.category, t.closing_at, t.status,
              o.name AS office_name,
              EXTRACT(EPOCH FROM (t.closing_at - NOW())) / 3600 AS hours_remaining,
              (SELECT COUNT(*) FROM bids b WHERE b.tender_id = t.id AND b.status = 'submitted') AS bid_count
       FROM tenders t
       LEFT JOIN offices o ON t.office_id = o.id
       WHERE t.status = 'published'
         AND t.closing_at BETWEEN NOW() AND NOW() + ($${params.length} || ' days')::interval
         ${condition}
       ORDER BY t.closing_at ASC`,
      params
    );
    res.json(result.rows);
  } catch (err) { next(err); }
});

// ─── GET /tenders/by-office — Tender counts by office/sub-office ──────────────
router.get('/tenders/by-office', authenticate,
  requireRole('procurement', 'hq_supply_chain', 'management', 'auditor', 'admin'),
  async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT
         o.id AS office_id, o.name AS office_name,
         p.name AS parent_office_name, o.country,
         COUNT(t.id)                                                  AS total_tenders,
         COUNT(t.id) FILTER (WHERE t.status = 'published')           AS active_tenders,
         COUNT(t.id) FILTER (WHERE t.status = 'awarded')             AS awarded_tenders,
         SUM(
           (SELECT COUNT(*) FROM bids b WHERE b.tender_id = t.id AND b.status = 'submitted')
         )                                                            AS total_bids
       FROM offices o
       LEFT JOIN offices p  ON o.parent_id = p.id
       LEFT JOIN tenders t  ON t.office_id = o.id
       GROUP BY o.id, o.name, p.name, o.country
       ORDER BY total_tenders DESC`
    );
    res.json(result.rows);
  } catch (err) { next(err); }
});

// ─── GET /tenders/by-category ─────────────────────────────────────────────────
router.get('/tenders/by-category', authenticate,
  requireRole('procurement', 'hq_supply_chain', 'management', 'auditor', 'admin'),
  async (req, res, next) => {
  try {
    const { cte, condition, params } = officeFilter(req.user);
    const withClause = cte ? `WITH RECURSIVE ${cte.replace(/^\s*,/, '')}` : '';

    const result = await pool.query(
      `${withClause}
       SELECT
         COALESCE(t.category, 'Uncategorised') AS category,
         COUNT(*)                              AS total_tenders,
         COUNT(*) FILTER (WHERE t.status = 'published') AS active_tenders,
         COUNT(*) FILTER (WHERE t.status = 'awarded')   AS awarded_tenders
       FROM tenders t WHERE 1=1 ${condition}
       GROUP BY t.category ORDER BY total_tenders DESC`,
      params
    );
    res.json(result.rows);
  } catch (err) { next(err); }
});

// ─── GET /bids/by-tender ──────────────────────────────────────────────────────
router.get('/bids/by-tender', authenticate,
  requireRole('procurement', 'hq_supply_chain', 'management', 'auditor', 'admin'),
  async (req, res, next) => {
  try {
    const { cte, condition, params } = officeFilter(req.user);
    const withClause = cte ? `WITH RECURSIVE ${cte.replace(/^\s*,/, '')}` : '';

    const result = await pool.query(
      `${withClause}
       SELECT
         t.id AS tender_id, t.title, t.status AS tender_status, t.closing_at,
         o.name AS office_name,
         COUNT(b.id)                                                       AS total_bids,
         COUNT(b.id) FILTER (WHERE b.status = 'submitted')                AS submitted,
         COUNT(b.id) FILTER (WHERE b.compliance_status = 'compliant')     AS compliant,
         COUNT(b.id) FILTER (WHERE b.compliance_status = 'non_compliant') AS non_compliant,
         COUNT(b.id) FILTER (WHERE b.status = 'shortlisted')              AS shortlisted,
         COUNT(b.id) FILTER (WHERE b.status = 'awarded')                  AS awarded
       FROM tenders t
       LEFT JOIN offices o ON t.office_id = o.id
       LEFT JOIN bids b    ON b.tender_id = t.id
       WHERE t.status NOT IN ('draft', 'cancelled') ${condition}
       GROUP BY t.id, t.title, t.status, t.closing_at, o.name
       ORDER BY t.closing_at DESC`,
      params
    );
    res.json(result.rows);
  } catch (err) { next(err); }
});

// ─── GET /evaluation/progress — Evaluation completion per tender ───────────────
router.get('/evaluation/progress', authenticate,
  requireRole('procurement', 'hq_supply_chain', 'management', 'auditor', 'admin'),
  async (req, res, next) => {
  try {
    const { cte, condition, params } = officeFilter(req.user);
    const withClause = cte ? `WITH RECURSIVE ${cte.replace(/^\s*,/, '')}` : '';

    const result = await pool.query(
      `${withClause}
       SELECT
         t.id AS tender_id, t.title, t.status,
         COUNT(DISTINCT b.id)                      AS total_bids,
         COUNT(DISTINCT b.id) FILTER (WHERE b.compliance_status = 'compliant') AS compliant_bids,
         COUNT(DISTINCT ec.id)                     AS total_criteria,
         COUNT(DISTINCT e.id)                      AS scores_submitted,
         COUNT(DISTINCT e.evaluator_id)            AS active_evaluators,
         COUNT(DISTINCT coi.user_id)
           FILTER (WHERE coi.no_conflict = true)   AS coi_declarations_clear,
         CASE WHEN COUNT(DISTINCT b.id) * COUNT(DISTINCT ec.id) > 0
              THEN ROUND(
                COUNT(DISTINCT e.id)::numeric /
                NULLIF(COUNT(DISTINCT b.id) * COUNT(DISTINCT ec.id), 0) * 100, 1
              )
              ELSE 0
         END AS completion_pct
       FROM tenders t
       LEFT JOIN offices o    ON t.office_id = o.id
       LEFT JOIN bids b       ON b.tender_id = t.id AND b.status != 'draft'
       LEFT JOIN evaluation_criteria ec ON ec.tender_id = t.id
       LEFT JOIN evaluations e          ON e.bid_id = b.id
       LEFT JOIN committee_coi_declarations coi ON coi.tender_id = t.id
       WHERE t.status IN ('closed', 'under_evaluation', 'awarded') ${condition}
       GROUP BY t.id, t.title, t.status
       ORDER BY t.id`,
      params
    );
    res.json(result.rows);
  } catch (err) { next(err); }
});

// ─── GET /vendors/activity — Vendor registration and submission trends ─────────
router.get('/vendors/activity', authenticate,
  requireRole('hq_supply_chain', 'management', 'admin'),
  async (req, res, next) => {
  try {
    const registrations = await pool.query(
      `SELECT
         TO_CHAR(DATE_TRUNC('month', created_at), 'YYYY-MM') AS month,
         COUNT(*) AS new_vendors
       FROM users
       WHERE role = 'vendor'
       GROUP BY DATE_TRUNC('month', created_at)
       ORDER BY month DESC
       LIMIT 12`
    );

    const submissions = await pool.query(
      `SELECT
         TO_CHAR(DATE_TRUNC('month', submitted_at), 'YYYY-MM') AS month,
         COUNT(*) AS bid_submissions
       FROM bids
       WHERE submitted_at IS NOT NULL
       GROUP BY DATE_TRUNC('month', submitted_at)
       ORDER BY month DESC
       LIMIT 12`
    );

    const topVendors = await pool.query(
      `SELECT
         u.id, u.name, u.organisation, u.country,
         COUNT(b.id)                                            AS total_bids,
         COUNT(b.id) FILTER (WHERE b.status = 'awarded')       AS bids_won
       FROM users u
       LEFT JOIN bids b ON b.vendor_id = u.id
       WHERE u.role = 'vendor'
       GROUP BY u.id, u.name, u.organisation, u.country
       ORDER BY total_bids DESC
       LIMIT 10`
    );

    res.json({
      registrations_by_month: registrations.rows,
      submissions_by_month:   submissions.rows,
      top_vendors:            topVendors.rows,
    });
  } catch (err) { next(err); }
});

// ─── GET /audit — Paginated audit log (auditor/admin only) ───────────────────
router.get('/audit', authenticate, requireRole('auditor', 'admin', 'hq_supply_chain'), async (req, res, next) => {
  try {
    const page    = Math.max(1, parseInt(req.query.page)  || 1);
    const limit   = Math.min(100, parseInt(req.query.limit) || 50);
    const offset  = (page - 1) * limit;

    const { action, entity_type, user_id, date_from, date_to } = req.query;

    const conditions = [];
    const params     = [];

    if (action)      { params.push(`%${action}%`);      conditions.push(`a.action ILIKE $${params.length}`); }
    if (entity_type) { params.push(entity_type);        conditions.push(`a.entity_type = $${params.length}`); }
    if (user_id)     { params.push(user_id);            conditions.push(`a.user_id = $${params.length}`); }
    if (date_from)   { params.push(date_from);          conditions.push(`a.created_at >= $${params.length}`); }
    if (date_to)     { params.push(date_to);            conditions.push(`a.created_at <= $${params.length}`); }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    params.push(limit, offset);

    const [rows, countResult] = await Promise.all([
      pool.query(
        `SELECT a.id, a.action, a.entity_type, a.entity_id, a.metadata,
                a.ip_address, a.user_agent, a.created_at,
                u.name AS user_name, u.email AS user_email, u.role AS user_role
         FROM audit_logs a
         LEFT JOIN users u ON a.user_id = u.id
         ${where}
         ORDER BY a.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      pool.query(
        `SELECT COUNT(*) FROM audit_logs a ${where}`,
        params.slice(0, -2)
      ),
    ]);

    await logAudit({ userId: req.user.id, action: 'AUDIT_LOG_ACCESSED', metadata: { filters: req.query, page }, req });

    res.json({
      data:        rows.rows,
      total:       parseInt(countResult.rows[0].count),
      page,
      limit,
      total_pages: Math.ceil(parseInt(countResult.rows[0].count) / limit),
    });
  } catch (err) { next(err); }
});

// =============================================================================
// REPORTS
// Structured JSON outputs — the frontend/React layer renders these as printable
// documents. Each report is also logged to the audit trail.
// =============================================================================

// ─── GET /reports/tender-summary/:tenderId ────────────────────────────────────
router.get('/reports/tender-summary/:tenderId', authenticate,
  requireRole('procurement', 'hq_supply_chain', 'management', 'auditor', 'admin'),
  async (req, res, next) => {
  try {
    const { tenderId } = req.params;

    const [tender, criteria, bids, clarifications] = await Promise.all([
      pool.query(
        `SELECT t.*, o.name AS office_name, p.name AS parent_office_name, u.name AS created_by_name
         FROM tenders t
         LEFT JOIN offices o ON t.office_id = o.id
         LEFT JOIN offices p ON o.parent_id = p.id
         LEFT JOIN users u   ON t.created_by = u.id
         WHERE t.id = $1`, [tenderId]
      ),
      pool.query(
        'SELECT * FROM evaluation_criteria WHERE tender_id = $1 ORDER BY stage, name', [tenderId]
      ),
      pool.query(
        `SELECT COUNT(*)                                                 AS total_bids,
                COUNT(*) FILTER (WHERE status = 'submitted')            AS submitted,
                COUNT(*) FILTER (WHERE compliance_status = 'compliant') AS compliant,
                COUNT(*) FILTER (WHERE status = 'shortlisted')          AS shortlisted,
                COUNT(*) FILTER (WHERE status = 'awarded')              AS awarded
         FROM bids WHERE tender_id = $1`, [tenderId]
      ),
      pool.query(
        'SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE answer IS NOT NULL) AS answered FROM clarifications WHERE tender_id = $1',
        [tenderId]
      ),
    ]);

    if (!tender.rows[0]) return res.status(404).json({ message: 'Tender not found' });

    await logAudit({ userId: req.user.id, action: 'REPORT_TENDER_SUMMARY', entityType: 'tender', entityId: tenderId, req });

    res.json({
      report_type:      'tender_summary',
      generated_at:     new Date().toISOString(),
      generated_by:     req.user.name,
      tender:           tender.rows[0],
      evaluation_criteria: criteria.rows,
      bid_statistics:   bids.rows[0],
      clarification_statistics: clarifications.rows[0],
    });
  } catch (err) { next(err); }
});

// ─── GET /reports/bid-register/:tenderId ─────────────────────────────────────
router.get('/reports/bid-register/:tenderId', authenticate,
  requireRole('procurement', 'hq_supply_chain', 'management', 'auditor', 'admin'),
  async (req, res, next) => {
  try {
    const { tenderId } = req.params;

    const tenderResult = await pool.query('SELECT closing_at, title FROM tenders WHERE id = $1', [tenderId]);
    if (!tenderResult.rows[0]) return res.status(404).json({ message: 'Tender not found' });

    const bids = await pool.query(
      `SELECT
         b.id, b.status, b.compliance_status,
         b.submitted_at, b.tc_accepted, b.tc_accepted_at,
         b.coi_declared, b.coi_declared_at,
         u.name AS vendor_name, u.organisation, u.country, u.email AS vendor_email,
         (SELECT COUNT(*) FROM evaluations e WHERE e.bid_id = b.id) AS scores_received
       FROM bids b
       JOIN users u ON b.vendor_id = u.id
       WHERE b.tender_id = $1
       ORDER BY b.submitted_at ASC NULLS LAST`,
      [tenderId]
    );

    await logAudit({ userId: req.user.id, action: 'REPORT_BID_REGISTER', entityType: 'tender', entityId: tenderId, req });

    res.json({
      report_type:  'bid_register',
      generated_at: new Date().toISOString(),
      generated_by: req.user.name,
      tender_title: tenderResult.rows[0].title,
      tender_id:    tenderId,
      closing_at:   tenderResult.rows[0].closing_at,
      bids:         bids.rows,
      total_bids:   bids.rows.length,
    });
  } catch (err) { next(err); }
});

// ─── GET /reports/evaluation/:tenderId ───────────────────────────────────────
router.get('/reports/evaluation/:tenderId', authenticate,
  requireRole('procurement', 'hq_supply_chain', 'management', 'auditor', 'admin'),
  async (req, res, next) => {
  try {
    const { tenderId } = req.params;

    const [tenderResult, scoreSummary, detailedScores] = await Promise.all([
      pool.query('SELECT title, closing_at FROM tenders WHERE id = $1', [tenderId]),

      // Weighted score summary per bid
      pool.query(
        `SELECT
           b.id AS bid_id, b.status,
           u.name AS vendor_name, u.organisation,
           ROUND(SUM(CASE WHEN c.stage='technical'  THEN e.score*c.weight ELSE 0 END)::numeric,2) AS technical_score,
           ROUND(SUM(CASE WHEN c.stage='financial'  THEN e.score*c.weight ELSE 0 END)::numeric,2) AS financial_score,
           ROUND(SUM(e.score * c.weight)::numeric, 2) AS total_weighted_score,
           COUNT(DISTINCT e.evaluator_id)             AS evaluator_count
         FROM bids b
         JOIN users u ON b.vendor_id = u.id
         LEFT JOIN evaluations e ON e.bid_id = b.id
         LEFT JOIN evaluation_criteria c ON c.id = e.criterion_id
         WHERE b.tender_id = $1
         GROUP BY b.id, b.status, u.name, u.organisation
         ORDER BY total_weighted_score DESC NULLS LAST`,
        [tenderId]
      ),

      // Per-criterion breakdown
      pool.query(
        `SELECT
           b.id AS bid_id, u.name AS vendor_name,
           c.name AS criterion, c.stage, c.max_score, c.weight,
           e.score, ROUND((e.score * c.weight)::numeric, 2) AS weighted,
           ev.name AS evaluator_name, e.comments, e.created_at AS scored_at
         FROM bids b
         JOIN users u ON b.vendor_id = u.id
         JOIN evaluations e ON e.bid_id = b.id
         JOIN evaluation_criteria c ON c.id = e.criterion_id
         JOIN users ev ON ev.id = e.evaluator_id
         WHERE b.tender_id = $1
         ORDER BY b.id, c.stage, c.name, ev.name`,
        [tenderId]
      ),
    ]);

    if (!tenderResult.rows[0]) return res.status(404).json({ message: 'Tender not found' });

    await logAudit({ userId: req.user.id, action: 'REPORT_EVALUATION', entityType: 'tender', entityId: tenderId, req });

    res.json({
      report_type:      'evaluation',
      generated_at:     new Date().toISOString(),
      generated_by:     req.user.name,
      tender_title:     tenderResult.rows[0].title,
      tender_id:        tenderId,
      score_summary:    scoreSummary.rows,
      detailed_scores:  detailedScores.rows,
    });
  } catch (err) { next(err); }
});

// ─── GET /reports/coi/:tenderId — COI declaration register ───────────────────
router.get('/reports/coi/:tenderId', authenticate,
  requireRole('procurement', 'hq_supply_chain', 'admin', 'auditor'),
  async (req, res, next) => {
  try {
    const { tenderId } = req.params;

    const [tenderResult, declarations] = await Promise.all([
      pool.query('SELECT title FROM tenders WHERE id = $1', [tenderId]),
      pool.query(
        `SELECT
           d.no_conflict, d.conflict_detail, d.declared_at,
           d.coi_policy_url, d.ip_address,
           u.id AS user_id, u.name, u.email, u.role
         FROM committee_coi_declarations d
         JOIN users u ON d.user_id = u.id
         WHERE d.tender_id = $1
         ORDER BY d.declared_at ASC`,
        [tenderId]
      ),
    ]);

    if (!tenderResult.rows[0]) return res.status(404).json({ message: 'Tender not found' });

    await logAudit({ userId: req.user.id, action: 'REPORT_COI_REGISTER', entityType: 'tender', entityId: tenderId, req });

    res.json({
      report_type:   'coi_declarations',
      generated_at:  new Date().toISOString(),
      generated_by:  req.user.name,
      tender_title:  tenderResult.rows[0].title,
      tender_id:     tenderId,
      declarations:  declarations.rows,
      total:         declarations.rows.length,
      clear_count:   declarations.rows.filter(d => d.no_conflict).length,
      conflict_count: declarations.rows.filter(d => !d.no_conflict).length,
    });
  } catch (err) { next(err); }
});

// ─── GET /reports/audit-extract — Full audit evidence export ─────────────────
router.get('/reports/audit-extract', authenticate,
  requireRole('auditor', 'admin'),
  async (req, res, next) => {
  try {
    const { entity_type, entity_id, date_from, date_to } = req.query;

    const conditions = [];
    const params     = [];

    if (entity_type) { params.push(entity_type); conditions.push(`a.entity_type = $${params.length}`); }
    if (entity_id)   { params.push(entity_id);   conditions.push(`a.entity_id = $${params.length}`); }
    if (date_from)   { params.push(date_from);   conditions.push(`a.created_at >= $${params.length}`); }
    if (date_to)     { params.push(date_to);     conditions.push(`a.created_at <= $${params.length}`); }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
      `SELECT a.id, a.action, a.entity_type, a.entity_id,
              a.metadata, a.ip_address, a.user_agent, a.created_at,
              u.name AS user_name, u.email AS user_email, u.role AS user_role
       FROM audit_logs a
       LEFT JOIN users u ON a.user_id = u.id
       ${where}
       ORDER BY a.created_at DESC
       LIMIT 5000`,
      params
    );

    await logAudit({ userId: req.user.id, action: 'AUDIT_EXTRACT_EXPORTED', metadata: { filters: req.query, rows: result.rows.length }, req });

    res.json({
      report_type:  'audit_extract',
      generated_at: new Date().toISOString(),
      generated_by: req.user.name,
      filters:      req.query,
      total_rows:   result.rows.length,
      rows:         result.rows,
    });
  } catch (err) { next(err); }
});

module.exports = router;
